import {
  AnnouncementStageMap,
  InvitationStageMap,
} from 'src/domain/common/types/stage';
import type { RoomStore } from '../types/room.type';
import {
  clearForMenuReroll,
  clearForRecoordinate,
  unreadyAll,
} from './stage-rewind';

/** 모든 단계에 값이 차 있는 방 */
function fullRoom(): RoomStore {
  const set = (...ids: string[]) => new Set(ids);
  return {
    roomId: 'invitation:1',
    version: 1,
    updatedAt: 0,
    stage: 'restaurant',
    participants: new Map([
      ['a', { userId: 'a', username: 'a', ready: true }],
      ['b', { userId: 'b', username: 'b', ready: true }],
    ]),
    recentMenu: new Map(),
    timeout: undefined,
    chat: [],
    date: { pickedByUser: new Map([['a', ['2026-12-20']]]) },
    time: { pickedByUser: new Map([['a', ['12:00–13:00']]]) },
    location: {
      candidates: new Map([['c1', { id: 'c1' } as never]]),
      votes: new Map([['c1', set('a', 'b')]]),
      maxCandidates: 5,
    },
    excludeMenu: {
      userExclusions: new Map([['a', new Map()]]),
      maxExclusionsPerUser: 3,
    },
    menu: {
      availableMenus: [
        { code: 'm1', label: '국수' },
        { code: 'm2', label: '돈가스' },
      ],
      menuPerUserSelections: new Map([['m1', set('a')]]),
      maxMenusPerUser: 2,
    },
    menuShown: [{ code: 'm0', label: '김밥' }],
    restaurant: {
      candidateIds: ['r1'],
      restaurantUserList: new Map([['a', 'r1']]),
    },
    final: {
      date: '2026-12-20',
      time: '12:00–13:00',
      location: { id: 'c1' } as never,
      excludeMenu: [],
      menu: { code: 'm1', label: '국수' },
      restaurant: { id: 'r1', label: '식당' } as never,
    },
    stageRetries: { date: 1, 'location-vote': 1, menu: 1, restaurant: 1 },
  };
}

describe('stage-rewind', () => {
  it('날짜로 돌아가면 날짜 선택·시간·날짜/시간 확정만 지운다', () => {
    const room = fullRoom();
    clearForRecoordinate(room, 'date', InvitationStageMap);
    expect(room.date?.pickedByUser.size).toBe(0);
    expect(room.time).toBeUndefined();
    expect(room.final.date).toBe('');
    expect(room.final.time).toBe('');
    // 뒤 단계 값은 다시 계산할 때까지 그대로 둔다(날짜에 기대지 않음)
    expect(room.location?.votes.get('c1')?.size).toBe(2);
    expect(room.final.menu).toBeDefined();
    // 날짜부터 뒤 단계는 다시 고르기를 새로 받는다
    expect(room.stageRetries).toEqual({});
  });

  it('장소 투표로 돌아가면 표·장소 확정·식당을 지우고 후보는 남긴다', () => {
    const room = fullRoom();
    clearForRecoordinate(room, 'location-vote', InvitationStageMap);
    expect(room.location?.votes.get('c1')?.size).toBe(0);
    expect(room.location?.candidates.size).toBe(1);
    expect(room.final.location).toBeUndefined();
    expect(room.restaurant).toBeUndefined();
    expect(room.final.restaurant).toBeUndefined();
    expect(room.final.menu).toBeDefined();
    expect(room.final.date).toBe('2026-12-20');
    expect(room.stageRetries).toEqual({ date: 1 });
  });

  it('메뉴 제외로 돌아가면 메뉴판까지 처음부터 만든다', () => {
    const room = fullRoom();
    clearForRecoordinate(room, 'exclude-menu', AnnouncementStageMap);
    expect(room.excludeMenu?.userExclusions.size).toBe(0);
    expect(room.final.excludeMenu).toBeUndefined();
    expect(room.menu).toBeUndefined();
    expect(room.menuShown).toBeUndefined();
    expect(room.final.menu).toBeUndefined();
    expect(room.restaurant).toBeUndefined();
    expect(room.final.location).toBeDefined();
  });

  it('메뉴로 돌아가면 메뉴 표·확정과 식당만 지우고 메뉴판은 남긴다', () => {
    const room = fullRoom();
    clearForRecoordinate(room, 'menu', AnnouncementStageMap);
    expect(room.menu?.menuPerUserSelections.get('m1')?.size).toBe(0);
    expect(room.menu?.availableMenus).toHaveLength(2);
    expect(room.final.menu).toBeUndefined();
    expect(room.restaurant).toBeUndefined();
    expect(room.stageRetries).toEqual({ date: 1, 'location-vote': 1 });
  });

  it('메뉴 다시 추천은 보인 메뉴를 겹치지 않게 모으고 메뉴 상태를 비운다', () => {
    const room = fullRoom();
    room.menuShown!.push({ code: 'm1', label: '국수' });
    clearForMenuReroll(room);
    expect(room.menuShown?.map((m) => m.code)).toEqual(['m0', 'm1', 'm2']);
    expect(room.menu).toBeUndefined();
    expect(room.final.menu).toBeUndefined();
    expect(room.stageRetries?.menu).toBeUndefined();
    expect(room.stageRetries?.restaurant).toBe(1);
  });

  it('unreadyAll 은 모두의 준비를 푼다', () => {
    const room = fullRoom();
    unreadyAll(room);
    expect([...room.participants.values()].some((p) => p.ready)).toBe(false);
  });
});
