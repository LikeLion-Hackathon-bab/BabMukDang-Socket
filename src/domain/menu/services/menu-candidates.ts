import type { MemberTaste, MenuRecommendation } from '../types/menu.type';
import { MENU_PROFILE } from '../data/menu-profile';

/** 투표에 올리는 메뉴 수 */
export const MENU_BALLOT_SIZE = 6;
/** 한 사람이 고를 수 있는 메뉴 수 */
export const MENU_PICK_LIMIT = 3;
/**
 * 걸러질 것을 감안해 추천 서버에 더 달라고 한다.
 * 추천 AI 메뉴의 절반쯤은 반찬·김치·떡이라 투표에 못 올리고, 알레르기로 더 빠질 수 있다.
 */
export const MENU_RECOMMEND_TOP_K = 80;

/**
 * 추천 AI 가 음식이 아닌 분류를 돌려줄 때가 있다(CDN 스레드 확인: 식별불가, blank1/2, 숟가락, test1/test3).
 * 분류 목록 categories.json 의 id 기준이다.
 */
const DENY_CODES = new Set([
  '00000000', // 식별불가
  '00000001', // blank1
  '00000002', // blank2
  '15011018', // test1
  '15011019', // test3
  'spoon', // 숟가락
]);
const DENY_LABELS = new Set(['식별불가', '숟가락']);
const DENY_LABEL_PATTERN = /^(blank|test)\s*\d*$/i;

/**
 * 추천이 모자랄 때 채우는 흔한 메뉴. code 는 categories.json 의 실제 id(CDN 이미지가 있다).
 */
export const FALLBACK_MENUS: MenuRecommendation[] = [
  { code: '01014004', label: '일반비빔밥' },
  { code: '04017001', label: '된장찌개' },
  { code: '10012003', label: '돈가스' },
  { code: '02011029', label: '짬뽕' },
  { code: '01015010', label: '제육덮밥' },
  { code: '02011013', label: '물냉면' },
  { code: '08014001', label: '떡볶이' },
  { code: '01016011', label: '연어초밥' },
  { code: '01014001', label: '김치볶음밥' },
  { code: '02011036', label: '해물칼국수' },
  // 아래는 알레르기 재료 묶음이 없는 메뉴. 알레르기로 위 메뉴가 빠져도 6개를 채운다
  { code: '04019001', label: '돼지고기김치찌개' },
  { code: '04019004', label: '순두부찌개' },
  { code: '04013002', label: '갈비탕' },
  { code: '04013015', label: '설렁탕' },
  { code: '04013004', label: '곰탕' },
  { code: '04013014', label: '삼계탕' },
  { code: '04013023', label: '육개장' },
  { code: '06012005', label: '불고기' },
  { code: '06012001', label: '닭갈비' },
  { code: '05012001', label: '소갈비찜' },
  { code: '05012003', label: '돼지고기수육' },
  { code: '05012004', label: '찜닭' },
  { code: '04013011', label: '닭볶음탕' },
  { code: '06012003', label: '돼지갈비' },
  { code: '01015003', label: '소고기국밥' },
];

/** 음식으로 투표에 올릴 수 있는 후보인가. label 이 없거나 code 와 같으면(이름 없는 코드) 뺀다 */
export function isBallotMenu(
  m: Partial<MenuRecommendation> | undefined,
): boolean {
  if (!m) return false;
  const code = typeof m.code === 'string' ? m.code.trim() : '';
  const label = typeof m.label === 'string' ? m.label.trim() : '';
  if (!code || !label || label === code) return false;
  if (DENY_CODES.has(code)) return false;
  if (DENY_LABELS.has(label) || DENY_LABEL_PATTERN.test(label)) return false;
  return true;
}

/**
 * 한 끼 식사 메뉴인가. 반찬·김치·떡·국(MENU_PROFILE m=0)은 투표에 올리지 않는다.
 * 프로필에 없는 코드(새로 생긴 메뉴)는 막지 않는다. 알레르기 확인은 blockedByAllergy 가 따로 한다.
 */
export function isMealMenu(code: string): boolean {
  const p = MENU_PROFILE[code];
  return !p || p.m === 1;
}

/** 참여자 중 한 명이라도 피해야 하는 메뉴인가(알레르기·못 먹는 재료). 한 명이라도 못 먹으면 뺀다 */
export function blockedByAllergy(
  m: MenuRecommendation,
  tastes: MemberTaste[],
): boolean {
  const p = MENU_PROFILE[m.code];
  return tastes.some(
    (t) =>
      // 재료 정보가 없는 메뉴는 확인할 수 없다. 알레르기를 등록한 사람이 있으면 올리지 않는다(#97)
      (!p && (t.allergies ?? []).length > 0) ||
      (p && (t.allergies ?? []).some((a) => p.a.includes(a))) ||
      (t.customAllergies ?? []).some(
        (w) => w.trim().length > 0 && m.label.includes(w.trim()),
      ),
  );
}

/** 한 글자 입력("파")은 파스타·파전까지 걸리므로 두 글자 이상만 이름에서 찾는다(Spring 개인 추천과 같다) */
export const MIN_NAME_MATCH = 2;

/**
 * 취향 점수. 좋아하는 음식 종류가 맞는 사람 수 - 싫어하는 음식 종류·재료가 맞는 사람 수 x 2.
 * 직접 입력한 좋아하는/못 먹는 음식은 메뉴 이름에 그 글자가 있으면 같은 점수로 센다(사람마다 한 번).
 * 싫어하는 메뉴는 빼지 않고 뒤로 보낸다(알레르기와 다르게 먹을 수는 있다).
 */
export function tasteScore(
  code: string,
  tastes: MemberTaste[],
  label = '',
): number {
  const p = MENU_PROFILE[code];
  const name = label.trim();
  const inName = (words: string[] | undefined) =>
    name.length > 0 &&
    (words ?? []).some(
      (w) => w.trim().length >= MIN_NAME_MATCH && name.includes(w.trim()),
    );
  let score = 0;
  for (const t of tastes) {
    if (
      (p && (t.likes ?? []).some((c) => p.c.includes(c))) ||
      inName(t.customLikes)
    )
      score += 1;
    if (
      (p &&
        (t.dislikes ?? []).some((c) => p.c.includes(c) || p.a.includes(c))) ||
      inName(t.customDislikes)
    )
      score -= 2;
  }
  return score;
}

/**
 * 음식이 아닌 것·곁들이·중복·제외 메뉴·참여자 알레르기 메뉴를 빼고 size 개를 고른다.
 * 참여자 취향(tastes)이 있으면 취향 점수로 다시 줄 세우고, 같은 점수면 추천 순서를 지킨다.
 * 모자라면 다음 추천 항목, 그다음 FALLBACK_MENUS 로 채운다.
 * 추천에서 온 후보는 recommended: true, 기본 메뉴는 false.
 */
export function buildMenuBallot(
  recommended: Array<Partial<MenuRecommendation>> | undefined,
  excluded: Array<Partial<MenuRecommendation>> = [],
  size = MENU_BALLOT_SIZE,
  tastes: MemberTaste[] = [],
  placeFirst: Array<MenuRecommendation & { tier?: number }> = [],
): MenuRecommendation[] {
  const excludedKeys = new Set(
    excluded.flatMap((e) => [e?.code, e?.label]).filter(Boolean) as string[],
  );
  const out: MenuRecommendation[] = [];
  const seenCodes = new Set<string>();
  const seenLabels = new Set<string>();
  const take = (
    m: Partial<MenuRecommendation>,
    fromAi: boolean,
    fitsPlace = false,
  ) => {
    if (out.length >= size || !isBallotMenu(m)) return;
    const code = m.code!.trim();
    const label = m.label!.trim();
    if (seenCodes.has(code) || seenLabels.has(label)) return;
    if (excludedKeys.has(code) || excludedKeys.has(label)) return;
    if (!isMealMenu(code) || blockedByAllergy({ code, label }, tastes)) return;
    seenCodes.add(code);
    seenLabels.add(label);
    out.push(
      fitsPlace
        ? { code, label, recommended: fromAi, fitsPlace: true }
        : { code, label, recommended: fromAi },
    );
  };
  // 취향 점수가 높은 순. sort 는 안정 정렬이라 같은 점수면 추천 순서가 그대로다
  const ranked = (recommended ?? [])
    .map((m, i) => ({
      m,
      i,
      s: tasteScore(
        String(m?.code ?? '').trim(),
        tastes,
        String(m?.label ?? ''),
      ),
    }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.m);
  // 약속 장소가 식당이면 그 식당 종류에 맞는 메뉴를 먼저 올린다.
  // 그 안에서는 취향 점수, 좁은 종류 먼저(tier), AI 추천 순서, 표 순서 차례로 줄 세운다.
  // 모자란 자리는 아래 AI 추천·기본 메뉴로 채운다
  const aiRank = new Map<string, number>();
  ranked.forEach((m, i) => {
    const code = String(m?.code ?? '').trim();
    if (code && !aiRank.has(code)) aiRank.set(code, i);
  });
  placeFirst
    .map((m, i) => ({
      m,
      i,
      s: tasteScore(m.code, tastes, m.label),
      t: m.tier ?? 0,
      r: aiRank.get(m.code) ?? Number.MAX_SAFE_INTEGER,
    }))
    // 참여자가 싫어하는 쪽(점수 < 0)인 식당 종류 메뉴는 먼저 올리지 않는다
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || a.t - b.t || a.r - b.r || a.i - b.i)
    .forEach(({ m }) => take(m, aiRank.has(m.code), true));
  // 추천 여부를 후보마다 붙여 화면이 'AI가 메뉴 추천을 했어요!' 를 판단하게 한다(#54)
  ranked.forEach((m) => take(m, true));
  FALLBACK_MENUS.forEach((m) => take(m, false));
  return out;
}
