import type {
  MemberTaste,
  MenuRecommendation,
} from 'src/domain/menu/types/menu.type';
import { RoomStore } from '../types/room.type';

/**
 * Spring 이 보낸 방 시드(참가자·최근 메뉴·취향)를 방에 담는 규칙.
 * 방 하나만 바꾸고, 저장(bump)·로그·나가기 처리는 부른 쪽(RoomStoreService)이 한다.
 */

/** 이름 필드를 맞춘 시드 참가자 */
export interface SeedParticipant {
  userId: string;
  username: string;
  userProfileImageURL?: string;
}

/** 참가자별 최근 메뉴와 취향(취향 필드는 없을 수 있다) */
export type SeedMenu = {
  userId: string;
  menu: MenuRecommendation[];
} & MemberTaste;

/** 초대 시드의 참가자 이름. Spring 은 userName 으로 보낸다(예전 형식 username 도 받는다) */
export const nameOf = (p: { username?: string; userName?: string }): string =>
  p.userName ?? p.username ?? '';

const toParticipant = (p: SeedParticipant) => ({
  userId: p.userId,
  username: p.username,
  userProfileImageURL: p.userProfileImageURL ?? '',
  ready: false,
});

/** 새 방에 명단·최근 메뉴·취향을 통째로 담는다 */
export function fillNewRoom(
  room: RoomStore,
  participants: SeedParticipant[],
  recentMenu: SeedMenu[],
): void {
  room.participants = new Map(
    participants.map((p) => [p.userId, toParticipant(p)]),
  );
  room.recentMenu = new Map(recentMenu.map((r) => [r.userId, r.menu]));
  setTastes(room, recentMenu, true);
}

/**
 * 이미 있는 방에 다시 시드가 오면(완료 이벤트 재전달, 입장 API) 진행 상태는 그대로 두고
 * 빠진 참가자만 더한다. Spring 이 커밋 전에 완료 이벤트를 발행해 마지막 참가자가
 * 빠진 명단으로 방이 먼저 만들어지는 경우를 입장 API 가 바로잡는다.
 * departedWindowMs 안에 나간 사람은 다시 넣지 않는다(나가기 전에 읽은 명단이 늦게 왔다, 재리뷰 R2-5).
 */
export function mergeIntoRoom(
  room: RoomStore,
  participants: SeedParticipant[],
  recentMenu: SeedMenu[],
  departedWindowMs: number,
  now = Date.now(),
): { added: string[]; skipped: string[]; tastesChanged: boolean } {
  const added: string[] = [];
  const skipped: string[] = [];
  for (const [uid, at] of room.departed ?? [])
    if (now - at > departedWindowMs) room.departed!.delete(uid);
  for (const p of participants ?? []) {
    if (!p?.userId || room.participants.has(p.userId)) continue;
    if (room.departed?.has(p.userId)) {
      skipped.push(p.userId);
      continue;
    }
    room.participants.set(p.userId, toParticipant(p));
    added.push(p.userId);
  }
  for (const r of recentMenu ?? [])
    if (r?.userId && !room.recentMenu.has(r.userId))
      room.recentMenu.set(r.userId, r.menu);
  const tastesChanged = setTastes(room, recentMenu, false);
  return { added, skipped, tastesChanged };
}

/**
 * 권위 시드(입장 API 가 DB 명단으로 보낸 시드)에 없는 참가자 id(리뷰 S2).
 * 명단이 비어 있으면 아무도 빼지 않는다.
 */
export function missingFromSeed(
  room: RoomStore,
  participants: Array<{ userId: string }>,
): string[] {
  const keep = new Set((participants ?? []).map((p) => p?.userId));
  if (keep.size === 0) return [];
  return Array.from(room.participants.keys()).filter((uid) => !keep.has(uid));
}

/**
 * 시드의 참여자별 취향을 방에 담는다. 취향 필드가 하나도 없으면(예전 Spring) 담지 않는다.
 * replace 면 통째로 바꾸고, 아니면 보낸 사람 것만 새 값으로 바꾼다. 바뀐 것이 있으면 true.
 */
export function setTastes(
  room: RoomStore,
  items: Array<{ userId: string } & MemberTaste> | undefined,
  replace: boolean,
): boolean {
  const before = JSON.stringify(Array.from(room.tastes?.entries() ?? []));
  if (replace || !room.tastes) room.tastes = new Map();
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  for (const r of items ?? []) {
    if (!r?.userId) continue;
    const t: MemberTaste = {
      likes: list(r.likes),
      dislikes: list(r.dislikes),
      allergies: list(r.allergies),
      customAllergies: list(r.customAllergies),
      customLikes: list(r.customLikes),
      customDislikes: list(r.customDislikes),
    };
    const any = [
      t.likes,
      t.dislikes,
      t.allergies,
      t.customAllergies,
      t.customLikes,
      t.customDislikes,
    ].some((v) => (v ?? []).length > 0);
    if (any) room.tastes.set(r.userId, t);
    else if ('likes' in r || 'allergies' in r) room.tastes.delete(r.userId); // 새 Spring 이 빈 취향을 보냄
  }
  return JSON.stringify(Array.from(room.tastes.entries())) !== before;
}
