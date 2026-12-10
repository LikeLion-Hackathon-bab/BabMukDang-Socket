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
 * - 같은 토큰의 결과는 짧게 기억한다. unknown 도 몇 초는 기억해 힘든 Spring 에 연결마다 다시 묻지 않는다.
 * - 같은 토큰을 동시에 물으면(탭 여러 개, 배포 뒤 다시 붙기) 요청 하나를 같이 기다린다.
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
/** Spring 이 답하지 않거나 5xx 일 때 같은 토큰을 다시 묻기까지 기다리는 시간 */
export const UNKNOWN_TTL_MS = 5_000;

type FetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{ status: number; text(): Promise<string> }>;

export class MemberStatusChecker {
  private readonly cache = new Map<
    string,
    { result: MemberCheck; at: number }
  >();
  /** 지금 Spring 에 묻고 있는 토큰. 같은 토큰은 이 답을 같이 기다린다 */
  private readonly inflight = new Map<string, Promise<MemberCheck>>();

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
    const hit = this.cache.get(key);
    if (hit) {
      const ttl = hit.result === 'unknown' ? UNKNOWN_TTL_MS : this.ttlMs;
      if (this.now() - hit.at < ttl) return hit.result;
    }
    const running = this.inflight.get(key);
    if (running) return running;
    // 묻기 시작한 때로 기억한다. 끝난 때로 하면 정지·로그아웃 반영이 시간 제한만큼 더 늦는다
    const startedAt = this.now();
    const p = this.ask(url, token)
      .then((result) => {
        this.remember(key, result, startedAt);
        return result;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async ask(url: string, token: string): Promise<MemberCheck> {
    try {
      const res = await this.fetchFn(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = await res.text().catch(() => '');
      if (res.status >= 200 && res.status < 300) return 'active';
      if (res.status === 401 || res.status === 403) {
        const code = codeOf(body);
        return code && REVOKED_CODES.includes(code) ? 'revoked' : 'unknown';
      }
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private remember(key: string, result: MemberCheck, at: number): void {
    // 다시 넣으면 순서가 맨 뒤로 간다. 가득 차면 가장 오래된 것 하나만 지운다(전체를 비우면 모두가 다시 묻는다)
    this.cache.delete(key);
    if (this.cache.size >= MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { result, at });
  }

  /** 기억하는 토큰 수(시험용) */
  get size(): number {
    return this.cache.size;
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
