/**
 * 아침(한국 시각 5시~10시 전)에 메뉴판 뒤로 보내는 무거운 식사 메뉴(치킨·피자·족발·고기구이·찜·회 등).
 * 빼지는 않는다. 가벼운 메뉴가 모자라면 이 메뉴로 채워 메뉴판이 비지 않게 한다.
 * Spring resources/menu/breakfast-heavy.tsv 와 같아야 한다. 복사본 test/fixtures/timetoeat-menu/breakfast-heavy.tsv 와
 * breakfast-heavy.spec.ts 가 비교하고, CI(menu:check)가 복사본과 Spring 파일을 비교한다.
 * 경계(5~10시)는 Spring MenuRecommendationService.isBreakfast, Client 홈 끼니 문구와 같다.
 */
import { sameDish } from './same-dish';

// prettier-ignore
export const BREAKFAST_HEAVY: string[] = [
  '04013005', // 매운탕
  '04013007', // 꽃게탕
  '04013008', // 낙지탕
  '04013011', // 닭볶음탕
  '04013018', // 연포탕
  '04013021', // 해물탕
  '04018002', // 곱창전골
  '04018003', // 소고기전골
  '05011001', // 대구찜
  '05011002', // 도미찜
  '05011008', // 아귀찜
  '05011012', // 해물찜
  '05012001', // 소갈비찜
  '05012002', // 돼지갈비찜
  '05012003', // 돼지고기수육
  '05012004', // 찜닭
  '05012005', // 족발
  '06012001', // 닭갈비
  '06012003', // 돼지갈비
  '06012006', // 소곱창구이
  '06012007', // 소양념갈비구이
  '06012009', // 양념왕갈비
  '06012013', // 치킨윙
  '07011004', // 해물파전
  '07013003', // 김치전
  '07013005', // 녹두빈대떡
  '07013011', // 파전
  '08011002', // 낙지볶음
  '08011005', // 오징어볶음
  '08011007', // 주꾸미볶음
  '08011008', // 해물볶음
  '08012009', // 고추잡채
  '08013006', // 오삼불고기
  '10011003', // 생선가스
  '10012001', // 닭강정
  '10012002', // 닭튀김
  '10012003', // 돈가스
  '10012005', // 양념치킨
  '10012006', // 치즈돈가스
  '10012007', // 치킨가스
  '10012008', // 탕수육
  '10012009', // 깐풍기
  '13011001', // 간장게장
  '13011007', // 양념게장
  '14011002', // 생선물회
  '14011004', // 광어회
  '14012001', // 육회
  '14012002', // 육사시미
  '93010001', // 피자
  '93010004', // 스테이크
  '93010020', // 마르게리타피자
  '93010021', // 페퍼로니피자
  '93010022', // 고르곤졸라피자
  '93010023', // 화덕피자
  '93010024', // 콤비네이션피자
  '94010001', // 삼겹살
  '94010002', // 목살구이
  '94010003', // 항정살
  '94010004', // 차돌박이
  '94010005', // 소고기구이
  '94010006', // 양꼬치
  '94010007', // 막창구이
  '94010009', // 보쌈
  '96010010', // 샤브샤브
  '97010001', // 마라탕
  '97010002', // 마라샹궈
  '97010003', // 꿔바로우
  '97010005', // 훠궈
  '97010013', // 양장피
];

const HEAVY = new Set(BREAKFAST_HEAVY.flatMap((c) => sameDish(c)));

/** 아침에 먹기엔 무거운 메뉴인가. 같은 음식 묶음(보쌈·수육)도 같이 본다 */
export function heavyForBreakfast(code: string): boolean {
  return HEAVY.has(code);
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const BREAKFAST_FROM_HOUR = 5;
export const BREAKFAST_TO_HOUR = 10;

/**
 * 약속 시각 문자열을 ms 로 읽는다. Spring 은 시간대 없는 LocalDateTime("2026-12-13T08:00")을 보내는데,
 * Date.parse 는 이것을 서버 시간대(컨테이너는 UTC)로 읽어 9시간 어긋난다. 시간대가 없으면 한국 시각으로 본다
 */
export function parseMeetingMs(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const s = iso.trim();
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
  const withZone = !hasZone && /T\d{2}:\d{2}/.test(s) ? `${s}+09:00` : s;
  return Date.parse(withZone);
}

/** 그 시각이 한국 시각 아침(5시~10시 전)인가. 서버 시간대와 상관없다 */
export function isBreakfastAt(ms: number): boolean {
  if (!Number.isFinite(ms)) return false;
  const hour = new Date(ms + KST_OFFSET_MS).getUTCHours();
  return hour >= BREAKFAST_FROM_HOUR && hour < BREAKFAST_TO_HOUR;
}
