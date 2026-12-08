import type { RoomStore } from '../types/room.type';
import { toKstMeetingDate } from './meeting-time';
import { kstNow, pastCutoffMinutes } from 'src/domain/time/services/past-time';
import { tasteScore } from 'src/domain/menu/services/menu-candidates';
import type { MenuRecommendation } from 'src/domain/menu/types/menu.type';

/**
 * 단계를 넘기기 전에 결과가 정해졌는지 본다 (F55 동점 재투표, F60 공통 날짜·시간 없음).
 * 정해지지 않았으면 다음 단계로 가지 않고 retryStage 로 돌아가 다시 고르게 한다.
 * 기존 stage-changed 이벤트에 reason·message 필드를 더해 알린다(하위 호환).
 */
export type StageRetryReason =
  | 'tie'
  | 'no-votes'
  | 'no-candidates'
  | 'no-common-date'
  | 'no-common-time'
  | 'no-time-left';

export interface StageRetry {
  reason: StageRetryReason;
  retryStage: string;
  message: string;
}

export const STAGE_RETRY_MESSAGES: Record<StageRetryReason, string> = {
  tie: '동점이네요. 채팅을 통해 의견 조율을 해 보세요! 대화 후에 다시 한 번 투표해 주세요.',
  'no-votes': '아직 아무도 고르지 않았어요. 하나 이상 골라 주세요.',
  'no-candidates': '아직 장소 후보가 없어요. 장소를 하나 이상 넣어 주세요.',
  'no-common-date': '모두가 가능한 날짜가 없어요. 날짜를 다시 정할게요.',
  'no-common-time': '모두가 가능한 시간대가 없어요. 날짜를 다시 정할게요.',
  // 정한 날짜에 남은 시간이 없을 때(오늘 밤 늦게·지난 날). 모르는 reason 이면 Client 는 이 문구를 그대로 띄운다
  'no-time-left':
    '정한 날짜에는 이제 고를 수 있는 시간이 없어요. 날짜를 다시 정할게요.',
};

export const NO_TIME_LEFT_MESSAGE = STAGE_RETRY_MESSAGES['no-time-left'];

/** 최다 득표가 1표 이상이고 둘 이상 후보가 같으면 동점 */
export function isTie(counts: number[]): boolean {
  const max = Math.max(0, ...counts);
  return max > 0 && counts.filter((c) => c === max).length >= 2;
}

function retry(
  reason: StageRetryReason,
  retryStage: string,
  message = STAGE_RETRY_MESSAGES[reason],
): StageRetry {
  return { reason, retryStage, message };
}

/** 투표로 정하는 단계와 그 확정값 이름 */
const VOTE_STAGE_FINAL_KEY = {
  'location-vote': 'location',
  menu: 'menu',
  restaurant: 'restaurant',
} as const;

/**
 * 정해지지 않은 투표 단계의 확정값을 비운다.
 * 동점일 때 첫 후보가 확정값으로 남아 잠금 거부·재접속 응답으로 새던 문제(재리뷰 V1-1)
 */
export function clearUndecidedFinal(
  room: RoomStore | undefined,
  stage: string,
): void {
  if (!room) return;
  const key = VOTE_STAGE_FINAL_KEY[stage as keyof typeof VOTE_STAGE_FINAL_KEY];
  if (key) room.final[key] = undefined;
}

function voteCounts(room: RoomStore, stage: string): number[] | undefined {
  switch (stage) {
    case 'location-vote': {
      const votes = room.location?.votes;
      return votes ? Array.from(votes.values()).map((s) => s.size) : undefined;
    }
    case 'menu': {
      const m = room.menu;
      return m
        ? m.availableMenus.map(
            (menu) => m.menuPerUserSelections.get(menu.label)?.size ?? 0,
          )
        : undefined;
    }
    case 'restaurant': {
      const r = room.restaurant;
      if (!r) return undefined;
      const tally = new Map<string, number>();
      r.restaurantUserList.forEach((id) =>
        tally.set(id, (tally.get(id) ?? 0) + 1),
      );
      return Array.from(tally.values());
    }
    default:
      return undefined;
  }
}

export function checkStageOutcome(
  room: RoomStore | undefined,
  stage: string,
  nowMs: number = Date.now(),
): StageRetry | undefined {
  if (!room) return undefined;
  switch (stage) {
    case 'date':
      if (room.final.date) return undefined;
      // 아무도 고르지 않았는데 '모두가 가능한 날짜가 없어요'가 뜨던 문제(#187)
      return hasPicks(room.date?.pickedByUser)
        ? retry('no-common-date', 'date')
        : retry('no-votes', 'date');
    case 'time':
      if (room.final.time) return undefined;
      // 정한 날짜에 남은 시간이 없으면 시간을 다시 골라도 정할 수 없다. 날짜로 돌아간다
      if (!pickTime(room, nowMs)) return retry('no-time-left', 'date');
      // 아무도 고르지 않았으면 날짜로 돌아가지 않고 시간을 다시 고른다
      return hasPicks(room.time?.pickedByUser)
        ? retry('no-common-time', 'date')
        : retry('no-votes', 'time');
    case 'location':
      // 후보가 없으면 투표 단계에서 고를 것이 없어 빠져나올 수 없다(재리뷰 N1)
      return room.location?.candidates.size
        ? undefined
        : retry('no-candidates', 'location');
    case 'location-vote':
    case 'menu':
    case 'restaurant': {
      // 동점은 표로 본다. 확정값이 이미 비워졌어도 이유는 tie 로 남는다
      const counts = voteCounts(room, stage);
      if (counts && isTie(counts)) return retry('tie', stage);
      // 아무도 고르지 않았거나 후보가 아직 안 왔으면 확정값이 없다. 다음 단계로 가지 않는다(재리뷰 V1-4)
      const key = VOTE_STAGE_FINAL_KEY[stage];
      return room.final[key] ? undefined : retry('no-votes', stage);
    }
    default:
      return undefined;
  }
}

function hasPicks(picked: Map<string, string[]> | undefined): boolean {
  if (!picked) return false;
  for (const list of picked.values()) if (list?.length) return true;
  return false;
}

/**
 * 다시 고르기 한 번 뒤에도 정해지지 않으면 자동으로 정한다(#187).
 * 식당(마지막, 전원 준비 필요)·장소 후보 넣기는 고를 후보가 없거나 범위 밖이라 하지 않는다.
 */
export const AUTO_DECIDE_STAGES = [
  'date',
  'time',
  'location-vote',
  'menu',
] as const;

export function canAutoDecide(stage: string): boolean {
  return (AUTO_DECIDE_STAGES as readonly string[]).includes(stage);
}

/** 같은 단계를 다시 고르게 하는 횟수. 이만큼 다시 한 뒤에도 안 정해지면 자동으로 정한다 */
export const STAGE_RETRY_LIMIT = 1;

/** 다시 고르기 안내 끝에 붙인다. 다음에는 자동으로 정한다는 것을 미리 알린다 */
export const AUTO_DECIDE_NEXT_HINT =
  '다음 마감에도 정해지지 않으면 자동으로 정해요.';

/**
 * 어떻게 정했는지. stage-changed 의 decidedBy 로 보낸다(옛 화면은 message 만 보여 준다).
 * - tie-random: 동점 후보 중 하나를 방·단계로 정한 무작위로 골랐다
 * - tie-break: 동점 후보를 정해 둔 기준(메뉴: 싫어하는 사람 수, 메뉴판 순서)으로 골랐다
 * - no-vote-default: 아무도 고르지 않아 기본값(후보 1순위·추천 1순위·가장 빠른 날 등)으로 정했다
 * - most-available: 모두 되는 날·시간이 없어 가장 많은 사람이 되는 날·시간으로 정했다
 */
export type AutoDecidedBy =
  'tie-random' | 'tie-break' | 'no-vote-default' | 'most-available';

export interface AutoDecision {
  decidedBy: AutoDecidedBy;
  /** 정한 값의 보이는 이름(날짜·시간·장소·메뉴) */
  label: string;
  message: string;
}

/** 방 id·단계로 정하는 무작위 번호. 같은 방·단계면 서버를 다시 띄워도 같은 후보가 뽑힌다 */
export function seededIndex(seed: string, size: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % size;
}

/**
 * 표가 가장 많은 후보를 고른다. 동점이면 breakers 를 차례로 적용해(값이 작은 쪽) 하나로 좁힌다.
 * 그래도 같으면 방 id·단계로 정한 무작위. breaker 는 몇 번째 기준으로 정했는지다
 */
function pickTied<T>(
  roomId: string,
  stage: string,
  items: T[],
  count: (item: T) => number,
  breakers: Array<(item: T, index: number) => number> = [],
): { item: T; decidedBy: AutoDecidedBy; breaker?: number } | undefined {
  if (items.length === 0) return undefined;
  const max = Math.max(0, ...items.map(count));
  if (max === 0) return { item: items[0], decidedBy: 'no-vote-default' };
  let top = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => count(item) === max);
  if (top.length === 1)
    return { item: top[0].item, decidedBy: 'most-available' };
  for (let b = 0; b < breakers.length; b++) {
    const value = (x: { item: T; index: number }) =>
      breakers[b](x.item, x.index);
    const min = Math.min(...top.map(value));
    top = top.filter((x) => value(x) === min);
    if (top.length === 1)
      return { item: top[0].item, decidedBy: 'tie-break', breaker: b };
  }
  return {
    item: top[seededIndex(`${roomId}:${stage}`, top.length)].item,
    decidedBy: 'tie-random',
  };
}

/** 지금 방에 남은 참여자 중 이 메뉴를 싫어하는 사람 수(취향 점수가 0보다 작은 사람) */
function dislikersOf(room: RoomStore, menu: MenuRecommendation): number {
  let n = 0;
  for (const uid of room.participants.keys()) {
    const t = room.tastes?.get(uid);
    if (t && tasteScore(menu.code, [t], menu.label) < 0) n++;
  }
  return n;
}

/** 메뉴 동점을 기준으로 정했을 때 문구. breaker 순서와 같다 */
const MENU_TIE_BREAK_MESSAGES = [
  (l: string) => `동점이라 싫어하는 사람이 가장 적은 메뉴(${l})로 정했어요.`,
  (l: string) => `동점이라 메뉴판에서 먼저 나온 메뉴(${l})로 정했어요.`,
];

const VOTE_MESSAGES: Record<
  'location-vote' | 'menu',
  Record<'tie-random' | 'no-vote-default', (label: string) => string>
> = {
  'location-vote': {
    'tie-random': (l) =>
      `동점이라 동점 장소 중 하나(${l})를 무작위로 골랐어요.`,
    'no-vote-default': (l) =>
      `아무도 고르지 않아서 먼저 올라온 장소(${l})로 정했어요.`,
  },
  menu: {
    'tie-random': (l) =>
      `동점이라 동점 메뉴 중 하나(${l})를 무작위로 골랐어요.`,
    'no-vote-default': (l) =>
      `아무도 고르지 않아서 추천 1순위 메뉴(${l})로 정했어요.`,
  },
};

/** 'YYYY-MM-DD' → 'YY. MM. DD'(화면이 보내는 날짜 꼴) */
function toPickDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${y.slice(2)}. ${m}. ${d}`;
}

function koreanDay(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${Number(m)}월 ${Number(d)}일`;
}

/** 'YYYY-MM-DD' 에 하루를 더한다 */
function nextDay(iso: string): string {
  const t = Date.UTC(
    Number(iso.slice(0, 4)),
    Number(iso.slice(5, 7)) - 1,
    Number(iso.slice(8, 10)) + 1,
  );
  return new Date(t).toISOString().slice(0, 10);
}

/** 오늘 늦은 시각이면 시간을 고를 칸이 거의 없다. 이 시각(분)부터는 내일을 가장 빠른 날로 본다 */
const LATE_FOR_TODAY_MIN = 22 * 60;

function decideDate(room: RoomStore, nowMs: number): AutoDecision | undefined {
  const now = kstNow(nowMs);
  const counts = new Map<string, number>();
  for (const list of room.date?.pickedByUser.values() ?? []) {
    for (const day of new Set((list ?? []).map((d) => toKstMeetingDate(d)))) {
      // 읽을 수 없거나 이미 지난 날은 셀 수 없다
      if (!day || day < now.date) continue;
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
  }
  if (counts.size === 0) {
    const day = now.minutes < LATE_FOR_TODAY_MIN ? now.date : nextDay(now.date);
    room.final.date = toPickDate(day);
    // 고른 날이 있었는데 모두 지났으면 그렇게 알린다
    const why = hasPicks(room.date?.pickedByUser)
      ? '고른 날짜가 모두 지나서'
      : '아무도 고르지 않아서';
    return {
      decidedBy: 'no-vote-default',
      label: koreanDay(day),
      message: `${why} 가장 빠른 날(${koreanDay(day)})로 정했어요.`,
    };
  }
  // 가장 많은 사람이 되는 날. 같으면 빠른 날(날짜는 빠를수록 좋다고 본다)
  const max = Math.max(...counts.values());
  const day = Array.from(counts.entries())
    .filter(([, c]) => c === max)
    .map(([d]) => d)
    .sort()[0];
  room.final.date = toPickDate(day);
  return {
    decidedBy: 'most-available',
    label: koreanDay(day),
    message: `모두 되는 날이 없어서 가장 많이 되는 날(${koreanDay(day)})로 정했어요.`,
  };
}

const SLOT = 30;

function parseRange(r: unknown): [number, number] | null {
  if (typeof r !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})\s*[–-]\s*(\d{1,2}):(\d{2})$/.exec(r.trim());
  if (!m) return null;
  const s = Number(m[1]) * 60 + Number(m[2]);
  const e = Number(m[3]) * 60 + Number(m[4]);
  return e > s ? [s, e] : null;
}

function hhmm(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** 아무도 시간을 안 골랐을 때 먼저 볼 식사 시간 */
const MEAL_SLOTS: [number, number][] = [
  [12 * 60, 13 * 60],
  [18 * 60, 19 * 60],
];

/** 시간을 정한다면 무엇으로 정할지 본다(방은 바꾸지 않는다). 정한 날짜에 남은 시간이 없으면 undefined */
function pickTime(room: RoomStore, nowMs: number): AutoDecision | undefined {
  const cutoff = pastCutoffMinutes(room.final.date, nowMs);
  // 지금 다음 칸부터 고를 수 있다
  const open = (start: number) => start > cutoff;
  const cover = new Array<number>(24 * (60 / SLOT)).fill(0);
  for (const list of room.time?.pickedByUser.values() ?? []) {
    const mine = new Set<number>();
    for (const r of list ?? []) {
      const range = parseRange(r);
      if (!range) continue;
      for (let t = range[0]; t < range[1] && t < 24 * 60; t += SLOT)
        if (open(t)) mine.add(Math.floor(t / SLOT));
    }
    mine.forEach((i) => cover[i]++);
  }
  const max = Math.max(...cover);
  if (max > 0) {
    // 가장 많은 사람이 되는 칸이 이어진 첫 구간
    const first = cover.indexOf(max);
    let last = first;
    while (last + 1 < cover.length && cover[last + 1] === max) last++;
    const label = `${hhmm(first * SLOT)}–${hhmm((last + 1) * SLOT)}`;
    return {
      decidedBy: 'most-available',
      label,
      message: `모두 되는 시간이 없어서 가장 많이 되는 시간(${label})으로 정했어요.`,
    };
  }
  // 아무도 안 골랐으면 점심·저녁 중 지나지 않은 때, 둘 다 지났으면 다음 정각 한 시간
  let slot = MEAL_SLOTS.find(([s]) => open(s));
  if (!slot && cutoff !== Number.POSITIVE_INFINITY) {
    const start = (Math.floor(cutoff / 60) + 1) * 60;
    if (start + 60 <= 24 * 60) slot = [start, start + 60];
  }
  if (!slot) return undefined;
  const label = `${hhmm(slot[0])}–${hhmm(slot[1])}`;
  const why = hasPicks(room.time?.pickedByUser)
    ? '고른 시간이 모두 지나서'
    : '아무도 고르지 않아서';
  return {
    decidedBy: 'no-vote-default',
    label,
    message: `${why} 가까운 식사 시간(${label})으로 정했어요.`,
  };
}

function decideTime(room: RoomStore, nowMs: number): AutoDecision | undefined {
  const decided = pickTime(room, nowMs);
  if (decided) room.final.time = decided.label;
  return decided;
}

/**
 * 다음 마감에 자동으로 정할 수 있는지. 정할 수 없으면 '자동으로 정해요'를 약속하지 않는다.
 * 날짜는 늘 정할 수 있다. 메뉴판이 비었거나 장소 후보가 없으면 정할 수 없다.
 */
export function canAutoDecideNow(
  room: RoomStore,
  stage: string,
  nowMs: number = Date.now(),
): boolean {
  switch (stage) {
    case 'date':
      return true;
    case 'time':
      return !!pickTime(room, nowMs);
    case 'location-vote':
      return !!room.location?.candidates.size;
    case 'menu':
      return !!room.menu?.availableMenus.length;
    default:
      return false;
  }
}

/**
 * 단계 결과를 자동으로 정해 room.final 에 넣는다. 정할 후보가 없으면 undefined(다시 고르기).
 * 동점은 방 id·단계로 정한 무작위, 무투표는 후보 1순위(장소는 먼저 올라온 것, 메뉴는 추천 순서),
 * 날짜·시간은 가장 많이 되는 것(없으면 가장 빠른 날·가까운 식사 시간)으로 정한다.
 */
export function autoDecide(
  room: RoomStore,
  stage: string,
  nowMs: number = Date.now(),
): AutoDecision | undefined {
  switch (stage) {
    case 'date':
      return decideDate(room, nowMs);
    case 'time':
      return decideTime(room, nowMs);
    case 'location-vote': {
      const loc = room.location;
      if (!loc) return undefined;
      const picked = pickTied(
        String(room.roomId),
        stage,
        Array.from(loc.candidates.values()),
        (c) => loc.votes.get(c.id)?.size ?? 0,
      );
      if (!picked) return undefined;
      room.final.location = picked.item;
      return voteDecision(stage, picked.decidedBy, picked.item.label);
    }
    case 'menu': {
      const m = room.menu;
      if (!m) return undefined;
      // 동점이면 싫어하는 사람이 적은 메뉴, 그다음 메뉴판에서 앞에 있는 메뉴(취향·추천 순서)로 정한다
      const picked = pickTied(
        String(room.roomId),
        stage,
        m.availableMenus,
        (menu) => m.menuPerUserSelections.get(menu.label)?.size ?? 0,
        [(menu) => dislikersOf(room, menu), (_menu, index) => index],
      );
      if (!picked) return undefined;
      room.final.menu = picked.item;
      return voteDecision(
        stage,
        picked.decidedBy,
        picked.item.label,
        picked.breaker,
      );
    }
    default:
      return undefined;
  }
}

/**
 * 마지막(식당) 단계 유예가 끝났을 때 정할 식당(C-02). 표가 하나도 없으면 undefined(정할 수 없음).
 * 모든 표로 가장 많은 후보를 고르고, 같으면 준비한 사람의 표로, 그래도 같으면 방 id 로 정한 무작위로 고른다.
 * 방은 바꾸지 않는다. 확정값은 부르는 쪽이 만든다(식당 확정값 규칙은 식당 서비스에 있다).
 */
export function pickRestaurantByDeadline(
  room: RoomStore,
  readyUserIds: string[],
): { id: string; decidedBy: AutoDecidedBy } | undefined {
  const r = room.restaurant;
  if (!r) return undefined;
  const all = new Map<string, number>();
  const ready = new Map<string, number>();
  const readySet = new Set(readyUserIds);
  r.restaurantUserList.forEach((restaurantId, userId) => {
    if (!r.candidateIds.includes(restaurantId)) return;
    all.set(restaurantId, (all.get(restaurantId) ?? 0) + 1);
    if (readySet.has(String(userId)))
      ready.set(restaurantId, (ready.get(restaurantId) ?? 0) + 1);
  });
  if (all.size === 0) return undefined;
  const max = Math.max(...all.values());
  let top = r.candidateIds.filter((id) => all.get(id) === max);
  if (top.length === 1) return { id: top[0], decidedBy: 'most-available' };
  const readyMax = Math.max(0, ...top.map((id) => ready.get(id) ?? 0));
  if (readyMax > 0) {
    top = top.filter((id) => (ready.get(id) ?? 0) === readyMax);
    if (top.length === 1) return { id: top[0], decidedBy: 'most-available' };
  }
  return {
    id: top[seededIndex(`${room.roomId}:restaurant`, top.length)],
    decidedBy: 'tie-random',
  };
}

/** 유예가 끝나 정했을 때 알릴 문구 */
export function restaurantDeadlineMessage(
  decidedBy: AutoDecidedBy,
  label: string,
): string {
  return decidedBy === 'tie-random'
    ? `시간이 지나 동점 식당 중 하나(${label})로 정했어요.`
    : `시간이 지나 준비한 사람 기준으로 식당(${label})을 정했어요.`;
}

function voteDecision(
  stage: 'location-vote' | 'menu',
  decidedBy: AutoDecidedBy,
  label: string,
  breaker?: number,
): AutoDecision {
  let message: string;
  if (decidedBy === 'most-available')
    // 최다 득표가 하나면 이미 정해졌어야 한다. 여기 오지 않지만 그대로 알린다
    message = `가장 많이 고른 ${stage === 'menu' ? '메뉴' : '장소'}(${label})로 정했어요.`;
  else if (decidedBy === 'tie-break')
    // 기준으로 정하는 것은 지금 메뉴뿐이다
    message = (
      MENU_TIE_BREAK_MESSAGES[breaker ?? 0] ?? MENU_TIE_BREAK_MESSAGES[0]
    )(label);
  else message = VOTE_MESSAGES[stage][decidedBy](label);
  return { decidedBy, label, message };
}
