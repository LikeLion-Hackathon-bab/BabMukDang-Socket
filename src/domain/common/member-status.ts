import { createHash } from 'node:crypto';

/**
 * 회원 상태 확인.
 * 소켓과 업로드 서명은 Spring 의 access 토큰을 서명·만료로만 검사한다. 그래서 정지·탈퇴한 회원,
 * 모든 기기에서 로그아웃한 회원의 토큰도 남은 수명(최대 1시간) 동안 통했다.
 * Spring 은 요청마다 회원 상태를 본다. 같은 토큰으로 가벼운 내 정보 요청을 보내 Spring 의 판단을 따른다.
 *
 * - Spring 이 회원 상태 때문에 거절하면(아래 코드) revoked.
 * - 그 밖의 답(성공, 404, 5xx, 시간 초과, 설정 없음)은 unknown 으로 보고 막지 않는다.
 *   Spring 이 잠깐 죽었다고 모든 조율방이 끊기면 안 된다.
 * - 같은 토큰의 결과는 짧게 기억한다.
 */
export type MemberCheck = 'active' | 'revoked' | 'unknown';

/** Spring 이 회원 상태 때문에 거절할 때 쓰는 오류 코드 */
export const REVOKED_CODES: readonly string[] = [
  'MEMBER_SUSPENDED', // 정지(403)
  'MEMBER_WITHDRAWN', // 탈퇴(401)
  'REQUEST_010', // INVALID_TOKEN: 회원 행 없음 등 Spring 이 이 토큰을 받지 않음(서명·클레임 오류 포함)
  'REQUEST_015', // SESSION_REVOKED: Spring #363(모든 기기 로그아웃) 병합 뒤부터 나온다. 지금 main 에는 없음
];

/** 열린 연결을 다시 확인하는 간격 */
export const MEMBER_RECHECK_MS = 60_000;

const MAX_ENTRIES = 10_000;

type FetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export class MemberStatusChecker {
  private readonly cache = new Map<
    string,
    { result: 'active' | 'revoked'; at: number }
  >();

  constructor(
    private readonly ttlMs = 30_000,
    private readonly timeoutMs = 2_000,
    private readonly fetchFn: FetchFn = (url, init) => fetch(url, init),
    private readonly now: () => number = Date.now,
  ) {}

  /** 확인할 Spring 주소. SPRING_API_SERVER(…/api/v1) 아래 내 프로필 */
  private url(): string | undefined {
    if (process.env.MEMBER_STATUS_CHECK === 'off') return undefined;
    const origin = process.env.SPRING_API_SERVER?.trim();
    if (!origin) return undefined;
    const base = origin.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
    return `${base}/api/v1/members/me/profile`;
  }

  async check(token: string): Promise<MemberCheck> {
    const url = this.url();
    if (!url) return 'unknown';
    const key = createHash('sha256').update(token).digest('hex');
    const now = this.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.result;

    let result: 'active' | 'revoked';
    try {
      const res = await this.fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = await res.text().catch(() => '');
      if (res.status >= 200 && res.status < 300) result = 'active';
      else if (res.status === 401 || res.status === 403) {
        const code = codeOf(body);
        if (!code || !REVOKED_CODES.includes(code)) return 'unknown';
        result = 'revoked';
      } else return 'unknown';
    } catch {
      return 'unknown';
    }
    if (this.cache.size >= MAX_ENTRIES) this.cache.clear();
    this.cache.set(key, { result, at: now });
    return result;
  }
}

function codeOf(body: string): string | undefined {
  try {
    const v = (JSON.parse(body) as { code?: unknown })?.code;
    return typeof v === 'string' ? v : undefined;
  } catch {
    return undefined;
  }
}
