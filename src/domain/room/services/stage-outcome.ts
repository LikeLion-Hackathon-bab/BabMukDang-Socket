import type { RoomStore } from '../types/room.type';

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
  | 'no-common-time';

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
};

/** 최다 득표가 1표 이상이고 둘 이상 후보가 같으면 동점 */
export function isTie(counts: number[]): boolean {
  const max = Math.max(0, ...counts);
  return max > 0 && counts.filter((c) => c === max).length >= 2;
}

function retry(reason: StageRetryReason, retryStage: string): StageRetry {
  return { reason, retryStage, message: STAGE_RETRY_MESSAGES[reason] };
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
): StageRetry | undefined {
  if (!room) return undefined;
  switch (stage) {
    case 'date':
      return room.final.date ? undefined : retry('no-common-date', 'date');
    case 'time':
      return room.final.time ? undefined : retry('no-common-time', 'date');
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
