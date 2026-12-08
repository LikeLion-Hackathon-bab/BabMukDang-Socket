import type { RoomStore } from '../types/room.type';

/**
 * 앞 단계로 돌아갈 때 지우는 규칙. 방 하나만 바꾸고 저장(bump)·로그는 부른 쪽이 한다.
 * 돌아간 단계와 그 단계에 기대는 뒤 단계의 선택·확정값만 지운다.
 * - 날짜: 날짜 선택, 시간 선택·확정 (시간은 날짜에 기댄다)
 * - 장소 투표: 장소 표·확정, 식당 후보·선택 (식당은 장소 근처에서 찾는다)
 * - 메뉴 제외: 제외·확정, 메뉴판·표, 식당
 * - 메뉴: 메뉴 표·확정, 식당
 * 장소 후보처럼 다시 쓸 수 있는 것은 남긴다.
 */

function clearRestaurant(room: RoomStore): void {
  room.restaurant = undefined;
  room.final.restaurant = undefined;
}

function clearMenu(room: RoomStore): void {
  room.menu = undefined;
  room.final.menu = undefined;
  // 못 먹는 메뉴부터 다시 고르면 메뉴판도 처음부터 만든다
  room.menuShown = undefined;
}

/**
 * target 단계와 그 뒤 단계의 선택·확정값을 지운다. target 은 RECOORDINATE_TARGETS(room.service.ts) 중 하나다.
 * order(그 방 종류의 단계 순서)로 target 이후 단계의 다시 고르기 횟수도 새로 준다(#187).
 */
export function clearForRecoordinate(
  room: RoomStore,
  target: string,
  order: Record<string, number>,
): void {
  const f = room.final;
  switch (target) {
    case 'date':
      room.date?.pickedByUser.clear();
      room.time = undefined;
      f.date = '';
      f.time = '';
      break;
    case 'location-vote':
      room.location?.votes.forEach((set) => set.clear());
      f.location = undefined;
      clearRestaurant(room);
      break;
    case 'exclude-menu':
      room.excludeMenu?.userExclusions.clear();
      f.excludeMenu = undefined;
      clearMenu(room);
      clearRestaurant(room);
      break;
    case 'menu':
      room.menu?.menuPerUserSelections.forEach((set) => set.clear());
      f.menu = undefined;
      clearRestaurant(room);
      break;
  }
  // 직접 앞 단계로 돌아가면 그 단계부터는 다시 고르기를 새로 한 번 준다(#187)
  if (room.stageRetries)
    for (const stage of Object.keys(room.stageRetries))
      if ((order[stage] ?? 0) >= order[target]) delete room.stageRetries[stage];
}

/**
 * AI 메뉴 다시 추천(#155) 전에 지금 메뉴판을 '보인 메뉴'에 더하고 메뉴 상태를 비운다.
 * 새 메뉴판은 메뉴 화면이 초기 상태를 다시 요청할 때 만든다(앞에 보인 메뉴는 뺀다).
 * room.menu 가 있어야 한다.
 */
export function clearForMenuReroll(room: RoomStore): void {
  const seen = new Map((room.menuShown ?? []).map((m) => [m.code, m] as const));
  for (const m of room.menu?.availableMenus ?? [])
    seen.set(m.code, { code: m.code, label: m.label });
  room.menuShown = Array.from(seen.values());
  room.menu = undefined;
  room.final.menu = undefined;
  // 새 메뉴판이면 다시 고르기를 새로 한 번 준다(#187)
  if (room.stageRetries) delete room.stageRetries.menu;
}

/** 이전 동의는 무효다. 모두의 준비를 푼다 */
export function unreadyAll(room: RoomStore): void {
  for (const p of room.participants.values()) p.ready = false;
}
