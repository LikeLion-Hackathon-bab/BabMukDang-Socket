import type { MemberTaste, MenuRecommendation } from '../types/menu.type';
import { MENU_PROFILE, type MenuProfile } from '../data/menu-profile';
import { EXTRA_MENU_PROFILE } from '../data/extra-menu-profile';
import { dishOf, sameDish } from '../data/same-dish';
import { heavyForBreakfast } from '../data/breakfast-heavy';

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

/** 메뉴 프로필. 추천 AI 메뉴(MENU_PROFILE)와 새 메뉴(9로 시작, EXTRA_MENU_PROFILE)를 함께 본다. 없으면 undefined */
export function profileOf(code: string): MenuProfile | undefined {
  return MENU_PROFILE[code] ?? EXTRA_MENU_PROFILE[code];
}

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
  const p = profileOf(code);
  return !p || p.m === 1;
}

/** 참여자 중 한 명이라도 피해야 하는 메뉴인가(알레르기·못 먹는 재료). 한 명이라도 못 먹으면 뺀다 */
export function blockedByAllergy(
  m: MenuRecommendation,
  tastes: MemberTaste[],
): boolean {
  const p = profileOf(m.code);
  // 새 메뉴 중 알레르기 칸이 없는 줄은 Spring 처럼 직접 입력한 알레르기까지 보고 막는다
  const extra = EXTRA_MENU_PROFILE[m.code];
  const unknownExtra = !!extra && !extra.allergyKnown;
  return tastes.some(
    (t) =>
      // 재료 정보가 없는 메뉴는 확인할 수 없다. 알레르기를 등록한 사람이 있으면 올리지 않는다(#97)
      (!p && (t.allergies ?? []).length > 0) ||
      (unknownExtra &&
        ((t.allergies ?? []).length > 0 ||
          (t.customAllergies ?? []).some((w) => w.trim().length > 0))) ||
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
  const p = profileOf(code);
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
 * 누군가 좋아하는 새 메뉴(EXTRA_MENU_PROFILE, 추천 AI 가 모르는 양식·아시안 등)도 같이 줄 세운다.
 * 한 종류(한식·양식…)는 메뉴판 절반까지만 먼저 올린다(MAX_SAME_KIND).
 * 모자라면 다음 추천 항목, 그다음 FALLBACK_MENUS, 남은 새 메뉴로 채운다.
 * 추천에서 온 후보는 recommended: true, 기본 메뉴·새 메뉴는 false.
 * random 은 같은 점수인 새 메뉴끼리의 순서를 섞는 데만 쓴다(시험에서 시드를 넣을 수 있다).
 */
export function buildMenuBallot(
  recommended: Array<Partial<MenuRecommendation>> | undefined,
  excluded: Array<Partial<MenuRecommendation>> = [],
  size = MENU_BALLOT_SIZE,
  tastes: MemberTaste[] = [],
  placeFirst: Array<MenuRecommendation & { tier?: number }> = [],
  // 메뉴판에 이미 올라 있는 메뉴(다시 추천받기에서 모자란 칸만 채울 때). 취향 1칸 확인에 같이 센다
  already: MenuRecommendation[] = [],
  random: () => number = Math.random,
  // 약속 시각(없으면 지금)이 한국 시각 아침이면 true. 치킨·족발 같은 무거운 메뉴를 맨 뒤로 보낸다
  breakfast = false,
): MenuRecommendation[] {
  const ranked = rankBallotPool(
    recommended,
    excluded,
    tastes,
    placeFirst,
    random,
  );
  const { head, tail } = breakfast ? lightFirst(ranked) : ranked;
  const pool = mixKinds(head, tail, size, tastes, already);
  return guaranteeEachTaste(pool, size, tastes, already, breakfast);
}

/**
 * 아침 메뉴판: 무거운 메뉴(breakfast-heavy)를 앞 후보에서 빼 맨 뒤로 보낸다. 빼지는 않는다.
 * 가벼운 메뉴(기본 메뉴·새 메뉴 포함)가 먼저 칸을 채우고, 그래도 모자라면 무거운 메뉴로 채운다.
 * Spring 개인 추천(MenuRecommendationService.forMealTime)과 같은 규칙이다.
 */
function lightFirst(pool: {
  head: MenuRecommendation[];
  tail: MenuRecommendation[];
}): {
  head: MenuRecommendation[];
  tail: MenuRecommendation[];
} {
  const heavy = (m: MenuRecommendation) => heavyForBreakfast(m.code);
  return {
    head: pool.head.filter((m) => !heavy(m)),
    tail: [
      ...pool.tail.filter((m) => !heavy(m)),
      ...pool.head.filter(heavy),
      ...pool.tail.filter(heavy),
    ],
  };
}

/** 한 메뉴판에 같은 종류는 절반(올림)까지만 먼저 올린다. Spring 개인 추천 diversify 와 같은 규칙 */
export const MAX_SAME_KIND = Math.ceil(MENU_BALLOT_SIZE / 2);

/** 메뉴의 대표 종류(프로필 c 의 첫 값). 모르면 undefined. Spring MenuProfiles.kindOf 와 같다 */
export function kindOf(code: string): string | undefined {
  return profileOf(code)?.c[0];
}

/** 새 메뉴(9로 시작) 전체를 random 으로 섞어 돌려준다. Spring 개인 추천도 새 메뉴를 섞어 붙인다 */
export function shuffledExtraMenus(
  random: () => number = Math.random,
): MenuRecommendation[] {
  const list = Object.entries(EXTRA_MENU_PROFILE).map(([code, p]) => ({
    code,
    label: p.label,
  }));
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

/**
 * 종류 섞기(D-RECO C3). 앞 후보(head)에서 한 종류가 MAX_SAME_KIND 칸을 넘으면 그 메뉴는 뒤로 미루고
 * 다른 종류의 다음 후보를 올린다. 다른 종류가 없으면 미룬 메뉴로 채운다(한식만 좋아하면 한식이 여전히 많다).
 * - 식당 종류 메뉴(fitsPlace)는 미루지 않는다(일식집이면 일식이 다 올라가도 된다)
 * - 한 명이라도 싫어하는 메뉴는 미룬 메뉴를 앞지르지 않는다
 * - 기본 메뉴·남은 새 메뉴(tail)는 섞기에 쓰지 않는다. 모자랄 때 채우는 용도다
 */
function mixKinds(
  head: MenuRecommendation[],
  tail: MenuRecommendation[],
  size: number,
  tastes: MemberTaste[],
  already: MenuRecommendation[],
): MenuRecommendation[] {
  const used = new Map<string, number>();
  const count = (m: MenuRecommendation) => {
    const k = kindOf(m.code);
    if (k) used.set(k, (used.get(k) ?? 0) + 1);
  };
  already.forEach(count);
  const block: MenuRecommendation[] = [];
  const later: MenuRecommendation[] = [];
  for (const m of head) {
    const k = kindOf(m.code);
    const full = block.length >= size;
    const over = !!k && (used.get(k) ?? 0) >= MAX_SAME_KIND && !m.fitsPlace;
    const disliked = later.length > 0 && dislikedByAnyone(m, tastes);
    if (full || over || disliked) {
      later.push(m);
      continue;
    }
    block.push(m);
    count(m);
  }
  // 다른 종류가 모자라 덜 찼으면 미룬 것(원래 순서)으로 채운다
  while (block.length < size && later.length > 0) block.push(later.shift()!);
  return [...block, ...later, ...tail];
}

/** 한 메뉴판에서 소수 취향 몫으로 바꿔 넣을 수 있는 최대 칸 수 */
export const MINORITY_TASTE_SLOTS = 2;

/** 참여자 중 한 명이라도 싫어하는 종류·재료·음식 이름이 든 메뉴인가 */
function dislikedByAnyone(
  m: Partial<MenuRecommendation>,
  tastes: MemberTaste[],
): boolean {
  const code = String(m.code ?? '').trim();
  const label = String(m.label ?? '');
  return tastes.some((t) => tasteScore(code, [t], label) < 0);
}

/** 이 사람이 좋아한다고 한 종류(또는 직접 입력한 음식 이름)에 맞는 메뉴인가 */
export function likedBy(t: MemberTaste, m: MenuRecommendation): boolean {
  const p = profileOf(m.code);
  if (p && (t.likes ?? []).some((c) => p.c.includes(c))) return true;
  return (t.customLikes ?? []).some(
    (w) => w.trim().length >= MIN_NAME_MATCH && m.label.includes(w.trim()),
  );
}

function hasLikes(t: MemberTaste): boolean {
  return (
    (t.likes ?? []).length > 0 ||
    (t.customLikes ?? []).some((w) => w.trim().length >= MIN_NAME_MATCH)
  );
}

/**
 * 참여자마다 좋아하는 메뉴가 메뉴판에 적어도 1칸은 있게 한다(AI3-02).
 * 점수 합으로만 줄 세우면 한식·한식·양식일 때 양식이 한 칸도 못 올라간다.
 * 빠진 사람 몫으로 뒤 후보 중 아무도 싫어하지 않는 메뉴를 찾아 맨 뒤 칸부터 바꾼다.
 * 다른 사람의 유일한 좋아하는 메뉴와 식당 종류 메뉴(fitsPlace)는 바꾸지 않는다. 최대 MINORITY_TASTE_SLOTS 칸.
 * 빠진 사람이 셋 이상이면 참여 순서대로 앞의 두 사람 몫만 넣는다(메뉴판 6칸 중 절반 넘게 바꾸지 않기 위해).
 */
function guaranteeEachTaste(
  pool: MenuRecommendation[],
  size: number,
  tastes: MemberTaste[],
  already: MenuRecommendation[] = [],
  breakfast = false,
): MenuRecommendation[] {
  const out = pool.slice(0, size);
  // 아침에는 가벼운 메뉴를 먼저 찾는다. 무거운 메뉴는 무거운 칸을 바꿀 때만 넣는다(가벼운 칸을 무거운 메뉴로 바꾸지 않기)
  const heavy = (m: MenuRecommendation) =>
    breakfast && heavyForBreakfast(m.code);
  const rest = pool.slice(size);
  const wanting = tastes.filter(hasLikes);
  let swaps = 0;
  for (const t of wanting) {
    if (swaps >= MINORITY_TASTE_SLOTS) break;
    if ([...already, ...out].some((m) => likedBy(t, m))) continue;
    const fits = (m: MenuRecommendation) =>
      likedBy(t, m) &&
      tastes.every((o) => tasteScore(m.code, [o], m.label) >= 0);
    // 같은 종류가 이미 절반인 메뉴는 다른 후보가 없을 때만 넣는다
    const kindFull = (m: MenuRecommendation) => {
      const k = kindOf(m.code);
      return (
        !!k &&
        [...already, ...out].filter((x) => kindOf(x.code) === k).length >=
          MAX_SAME_KIND
      );
    };
    let pick = rest.findIndex((m) => fits(m) && !heavy(m) && !kindFull(m));
    if (pick < 0) pick = rest.findIndex((m) => fits(m) && !heavy(m));
    if (pick < 0) pick = rest.findIndex((m) => fits(m) && !kindFull(m));
    if (pick < 0) pick = rest.findIndex(fits);
    if (pick < 0) continue;
    // 다른 사람이 좋아하는 메뉴가 그것 하나뿐이면 그 칸은 지킨다
    const soleHit = (i: number) =>
      wanting.some(
        (o) =>
          likedBy(o, out[i]) && out.filter((m) => likedBy(o, m)).length === 1,
      );
    const keep = (i: number) =>
      out[i].fitsPlace || soleHit(i) || (heavy(rest[pick]) && !heavy(out[i]));
    let j = out.length - 1;
    while (j >= 0 && keep(j)) j--;
    if (j < 0 && heavy(rest[pick])) continue;
    if (j < 0) break;
    const [m] = rest.splice(pick, 1);
    rest.unshift(out[j]);
    out[j] = m;
    swaps += 1;
  }
  return out;
}

/**
 * buildMenuBallot 의 줄 세우기: 거를 것 거르고 넣을 순서대로 후보를 돌려준다.
 * head = 식당 종류 메뉴 + 취향 순으로 줄 세운 후보(추천 AI 후보, 없으면 기본 메뉴 + 누군가 좋아하는 새 메뉴).
 * tail = 모자랄 때 채우는 기본 메뉴와 남은 새 메뉴.
 */
function rankBallotPool(
  recommended: Array<Partial<MenuRecommendation>> | undefined,
  excluded: Array<Partial<MenuRecommendation>>,
  tastes: MemberTaste[],
  placeFirst: Array<MenuRecommendation & { tier?: number }>,
  random: () => number,
): { head: MenuRecommendation[]; tail: MenuRecommendation[] } {
  // 제외한 메뉴의 같은 음식(감자탕을 빼면 뼈해장국도)도 뺀다
  const excludedKeys = new Set(
    excluded
      .flatMap((e) => [
        e?.code,
        e?.label,
        ...(typeof e?.code === 'string' ? sameDish(e.code.trim()) : []),
      ])
      .filter(Boolean) as string[],
  );
  const seenCodes = new Set<string>();
  const seenLabels = new Set<string>();
  // 이름만 다른 같은 음식(뼈해장국·감자탕)은 한 칸만
  const seenDishes = new Set<string>();
  const usable = (m: Partial<MenuRecommendation> | undefined) => {
    if (!isBallotMenu(m)) return false;
    const code = m!.code!.trim();
    const label = m!.label!.trim();
    if (excludedKeys.has(code) || excludedKeys.has(label)) return false;
    return isMealMenu(code) && !blockedByAllergy({ code, label }, tastes);
  };
  const take = (
    to: MenuRecommendation[],
    m: Partial<MenuRecommendation>,
    fromAi: boolean,
    fitsPlace = false,
  ) => {
    if (!usable(m)) return;
    const code = m.code!.trim();
    const label = m.label!.trim();
    if (seenCodes.has(code) || seenLabels.has(label)) return;
    if (seenDishes.has(dishOf(code))) return;
    seenCodes.add(code);
    seenLabels.add(label);
    seenDishes.add(dishOf(code));
    to.push(
      fitsPlace
        ? { code, label, recommended: fromAi, fitsPlace: true }
        : { code, label, recommended: fromAi },
    );
  };
  const score = (m: Partial<MenuRecommendation> | undefined) =>
    tasteScore(String(m?.code ?? '').trim(), tastes, String(m?.label ?? ''));
  // 취향 점수가 높은 순. sort 는 안정 정렬이라 같은 점수면 추천 순서가 그대로다
  const ranked = (recommended ?? [])
    .map((m, i) => ({ m, i, s: score(m) }))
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
  const head: MenuRecommendation[] = [];
  const tail: MenuRecommendation[] = [];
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
    .forEach(({ m }) => take(head, m, aiRank.has(m.code), true));
  // 추천 AI 는 원래 메뉴 405개(대부분 한식)만 안다. Spring 개인 추천처럼 새 메뉴도 후보에 넣는다(D-RECO C2).
  // 누군가 좋아하고 아무도 싫어하지 않는 새 메뉴만 AI 후보와 같이 취향 순으로 줄 세우고(같은 점수면 AI 후보 먼저),
  // 나머지 새 메뉴는 기본 메뉴 뒤에 둔다. 아무도 고르지 않은 종류가 흔한 기본 메뉴를 밀어내지 않게.
  // 추천 서버가 실패했거나 쓸 후보를 하나도 안 줬으면 기본 메뉴가 AI 후보 자리를 맡는다(Spring 의 대신 후보와 같다)
  const extras = shuffledExtraMenus(random);
  const liked = extras.filter(
    (m) => score(m) > 0 && !dislikedByAnyone(m, tastes),
  );
  const aiUsable = ranked.some(usable);
  const primary: Array<{ m: Partial<MenuRecommendation>; ai: boolean }> =
    aiUsable
      ? ranked.map((m) => ({ m, ai: true }))
      : FALLBACK_MENUS.map((m) => ({ m, ai: false }));
  // 추천 여부를 후보마다 붙여 화면이 'AI가 메뉴 추천을 했어요!' 를 판단하게 한다(#54)
  [...primary, ...liked.map((m) => ({ m, ai: false }))]
    .map((x, i) => ({ ...x, i, s: score(x.m) }))
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .forEach(({ m, ai }) => take(head, m, ai));
  FALLBACK_MENUS.forEach((m) => take(tail, m, false));
  extras.forEach((m) => take(tail, m, false));
  return { head, tail };
}
