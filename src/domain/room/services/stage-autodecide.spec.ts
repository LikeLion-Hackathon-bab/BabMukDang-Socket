import type { Server } from 'socket.io';
import { RoomHandlers } from '../gateway/room.gateway';
import { RoomStoreService } from './room.service';
import { InvitationStageMap } from 'src/domain/common/types/stage';
import {
  AUTO_DECIDE_NEXT_HINT,
  NO_TIME_LEFT_MESSAGE,
  autoDecide,
  canAutoDecideNow,
  checkStageOutcome,
  seededIndex,
} from './stage-outcome';
import type { RoomStore } from '../types/room.type';

// 2026-12-15 12:00 KST
const BEFORE_DEC_20 = Date.parse('2026-12-15T03:00:00Z');

/**
 * #187 동점·무투표 무한 반복
 * - 같은 단계 다시 고르기는 한 번만. 두 번째에도 안 정해지면 자동으로 정하고 decidedBy 로 알린다
 * - 식당(마지막 단계)은 자동으로 정하지 않는다
 */
const logger = { log: () => {}, error: () => {}, warn: () => {} } as never;

function setup(kind: 'invitation' | 'announcement', stage: string, id = 5) {
  const store = new RoomStoreService(logger);
  const roomId = `${kind}:${id}`;
  if (kind === 'invitation')
    store.seedFromInvitation(roomId, {
      participants: [
        { userId: '1', username: 'a' },
        { userId: '2', username: 'b' },
      ],
      recentMenu: [],
    } as never);
  else
    store.seedFromAnnouncement(roomId, {
      participants: ['1', '2', '3', '4'].map((u) => ({
        userId: u,
        userName: u,
      })),
      recentMenu: [],
    } as never);
  store.setStage(roomId, stage as never);
  const emitted: Array<{ ev: string; payload: any }> = [];
  const persist = jest.fn().mockResolvedValue(undefined);
  const handlers = new RoomHandlers(logger, store, {
    saveConfirmedRestaurant: persist,
    saveInvitationResult: persist,
  } as never);
  const server = {
    to: () => ({
      emit: (ev: string, payload: unknown) => emitted.push({ ev, payload }),
    }),
  } as unknown as Server;
  if (kind === 'invitation') handlers.handleAutoProgressInvitation(server);
  else handlers.handleAutoProgressAnnouncement(server);
  const complete = async () => {
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId, stage: store.getStage(roomId) });
    await new Promise((r) => setImmediate(r));
  };
  const room = store.getRoom(roomId)!;
  const changes = () =>
    emitted.filter((e) => e.ev === 'stage-changed').map((e) => e.payload);
  return { store, roomId, room, emitted, persist, complete, changes };
}

function menuTie(room: RoomStore) {
  room.menu = {
    availableMenus: [
      { code: 'a', label: '초밥' },
      { code: 'b', label: '국밥' },
      { code: 'c', label: '쌀국수' },
    ],
    menuPerUserSelections: new Map([
      ['초밥', new Set(['1', '2'])],
      ['국밥', new Set(['3', '4'])],
    ]),
    maxMenusPerUser: 1,
  };
}

function locations(room: RoomStore, votes: Record<string, string[]>) {
  const cand = (id: string) => ({
    id,
    label: `장소${id}`,
    ref: { placeId: id },
  });
  room.location = {
    candidates: new Map(['c1', 'c2', 'c3'].map((id) => [id, cand(id)])),
    votes: new Map(
      Object.entries(votes).map(([id, users]) => [id, new Set(users)]),
    ),
    maxCandidates: 20,
  };
}

describe('#187 다시 고르기 한 번 뒤 자동 결정', () => {
  it('메뉴 동점: 처음은 다시 고르기(다음엔 자동이라고 안내), 두 번째는 메뉴판 앞 메뉴로 정하고 넘어간다', async () => {
    const t = setup('announcement', 'menu');
    menuTie(t.room);
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('menu');
    expect(t.changes()[0]).toMatchObject({
      stage: 'menu',
      reason: 'tie',
      autoDecideNext: true,
    });
    expect(t.changes()[0].message).toContain(AUTO_DECIDE_NEXT_HINT);

    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    const label = t.room.final.menu?.label;
    // 싫어하는 사람 수가 같으면(취향 없음) 메뉴판에서 앞에 있는 메뉴
    expect(label).toBe('초밥');
    const sc = t.changes()[1];
    expect(sc).toMatchObject({
      stage: 'restaurant',
      decidedBy: 'tie-break',
      decidedStage: 'menu',
    });
    expect(sc.reason).toBeUndefined();
    expect(sc.message).toBe(
      '동점이라 메뉴판에서 먼저 나온 메뉴(초밥)로 정했어요.',
    );
    // 막아 뒀던 확정값을 보낸다
    const fs = t.emitted.find((e) => e.ev === 'final-state-response');
    expect(fs?.payload.finalState.menu.label).toBe(label);
  });

  it('메뉴 무투표 두 번: 추천 1순위 메뉴로 정한다', async () => {
    const t = setup('announcement', 'menu');
    menuTie(t.room);
    t.room.menu!.menuPerUserSelections.clear();
    await t.complete();
    expect(t.changes()[0]).toMatchObject({ stage: 'menu', reason: 'no-votes' });
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    expect(t.room.final.menu?.label).toBe('초밥');
    expect(t.changes()[1]).toMatchObject({
      decidedBy: 'no-vote-default',
      message: '아무도 고르지 않아서 추천 1순위 메뉴(초밥)로 정했어요.',
    });
  });

  it('장소 투표 무투표 두 번: 먼저 올라온 후보로 정한다', async () => {
    const t = setup('announcement', 'location-vote');
    locations(t.room, {});
    await t.complete();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('exclude-menu');
    expect(t.room.final.location?.id).toBe('c1');
    expect(t.changes()[1]).toMatchObject({
      decidedBy: 'no-vote-default',
      decidedStage: 'location-vote',
      message: '아무도 고르지 않아서 먼저 올라온 장소(장소c1)로 정했어요.',
    });
  });

  it('장소 투표 동점 두 번: 동점 후보(c2·c3) 안에서만 고른다', async () => {
    const t = setup('announcement', 'location-vote');
    locations(t.room, { c1: ['1'], c2: ['2', '3'], c3: ['4', '1'] });
    await t.complete();
    await t.complete();
    expect(['c2', 'c3']).toContain(t.room.final.location?.id);
    expect(t.changes()[1].decidedBy).toBe('tie-random');
  });

  it('식당(마지막 단계)은 몇 번이 되어도 자동으로 정하지 않는다', async () => {
    const t = setup('announcement', 'restaurant');
    t.room.restaurant = {
      candidateIds: ['r1', 'r2'],
      restaurantUserList: new Map([
        ['1', 'r1'],
        ['2', 'r1'],
        ['3', 'r2'],
        ['4', 'r2'],
      ]),
    };
    await t.complete();
    await t.complete();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    expect(t.persist).not.toHaveBeenCalled();
    expect(t.changes().every((c) => c.reason === 'tie')).toBe(true);
    expect(t.changes().some((c) => c.decidedBy || c.autoDecideNext)).toBe(
      false,
    );
  });

  it('장소 후보가 없으면 고를 것이 없어 계속 다시 넣게 한다', async () => {
    const t = setup('announcement', 'location');
    await t.complete();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('location');
    expect(t.changes().map((c) => c.reason)).toEqual([
      'no-candidates',
      'no-candidates',
    ]);
  });

  it('날짜 무투표: 문구는 no-votes, 두 번째에는 가장 빠른 날로 정하고 시간 단계로', async () => {
    const t = setup('invitation', 'date');
    await t.complete();
    expect(t.changes()[0]).toMatchObject({ stage: 'date', reason: 'no-votes' });
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('time');
    expect(t.room.final.date).toMatch(/^\d{2}\. \d{2}\. \d{2}$/);
    expect(t.changes()[1]).toMatchObject({
      stage: 'time',
      decidedBy: 'no-vote-default',
      decidedStage: 'date',
    });
  });

  it('시간 무투표: 날짜로 돌아가지 않고 시간을 다시 고른다', async () => {
    // 박아 둔 날짜(26. 12. 20)보다 앞선 시각으로 고정한다
    const now = jest.spyOn(Date, 'now').mockReturnValue(BEFORE_DEC_20);
    try {
      const t = setup('invitation', 'time');
      t.room.final.date = '26. 12. 20';
      await t.complete();
      expect(t.store.getStage(t.roomId)).toBe('time');
      expect(t.changes()[0]).toMatchObject({
        stage: 'time',
        reason: 'no-votes',
      });
      expect(t.room.final.date).toBe('26. 12. 20');
    } finally {
      now.mockRestore();
    }
  });

  it('공통 시간 없음이 두 번이면 가장 많이 되는 시간으로 정하고 장소로', async () => {
    const t = setup('invitation', 'time');
    const pick = () => {
      t.room.final.date = '99. 12. 20';
      t.room.time = {
        pickedByUser: new Map([
          ['1', ['10:00–11:00']],
          ['2', ['12:00–13:00']],
        ]),
      };
    };
    pick();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('date');
    // 날짜로 돌아가는 다시 고르기는 자동 결정을 약속하지 않는다
    expect(t.changes()[0]).toMatchObject({
      stage: 'date',
      reason: 'no-common-time',
    });
    expect(t.changes()[0].autoDecideNext).toBeUndefined();
    expect(t.changes()[0].message).not.toContain(AUTO_DECIDE_NEXT_HINT);
    // 날짜는 다시 정해졌다고 보고 시간으로 돌아온다
    t.store.setStage(t.roomId, 'time');
    pick();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('location');
    expect(t.room.final.time).toBe('10:00–11:00');
    expect(t.changes()[1]).toMatchObject({
      decidedBy: 'most-available',
      decidedStage: 'time',
    });
  });

  it('메뉴판이 비어 있으면 정할 수 없으니 자동 결정을 약속하지 않는다', async () => {
    const t = setup('announcement', 'menu', 7);
    t.room.menu = {
      availableMenus: [],
      menuPerUserSelections: new Map(),
      maxMenusPerUser: 1,
    };
    await t.complete();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('menu');
    for (const sc of t.changes()) {
      expect(sc).toMatchObject({ stage: 'menu', reason: 'no-votes' });
      expect(sc.autoDecideNext).toBeUndefined();
      expect(sc.message).not.toContain(AUTO_DECIDE_NEXT_HINT);
    }
  });

  it('오늘 23시 넘어 시간을 못 정하면 시간을 되풀이하지 않고 날짜로 돌아간다', async () => {
    // 2026-12-05 23:10 KST
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Date.parse('2026-12-05T14:10:00Z'));
    try {
      const t = setup('invitation', 'time', 8);
      t.room.final.date = '26. 12. 05';
      await t.complete();
      expect(t.store.getStage(t.roomId)).toBe('date');
      expect(t.changes()[0]).toMatchObject({
        stage: 'date',
        reason: 'no-time-left',
        message: NO_TIME_LEFT_MESSAGE,
      });
      expect(t.changes()[0].autoDecideNext).toBeUndefined();
      // 같은 날을 다시 골라 와도 시간에 머물지 않는다
      t.store.setStage(t.roomId, 'time');
      t.room.final.date = '26. 12. 05';
      await t.complete();
      expect(t.store.getStage(t.roomId)).toBe('date');
      expect(t.changes()[1].autoDecideNext).toBeUndefined();
    } finally {
      now.mockRestore();
    }
  });

  it('메뉴를 다시 추천받으면 메뉴 다시 고르기를 새로 한 번 준다', async () => {
    const t = setup('announcement', 'menu', 9);
    menuTie(t.room);
    await t.complete();
    expect(t.room.stageRetries).toEqual({ menu: 1 });
    expect(t.store.rerollMenu(t.roomId)).toBe('ok');
    expect(t.room.stageRetries?.menu).toBeUndefined();
    // 새 메뉴판에서 또 동점이면 자동으로 정하지 않고 한 번 더 고르게 한다
    menuTie(t.room);
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('menu');
    expect(t.changes()[1]).toMatchObject({ stage: 'menu', reason: 'tie' });
  });

  it('앞 단계로 돌아가면(재조율) 그 단계부터 다시 고르기를 새로 한 번 준다', async () => {
    const t = setup('invitation', 'menu', 6);
    menuTie(t.room);
    await t.complete();
    expect(t.room.stageRetries).toEqual({ menu: 1 });
    t.room.stageRetries = { ...t.room.stageRetries, date: 1 };
    expect(
      t.store.recoordinate(t.roomId, 'location-vote', InvitationStageMap),
    ).toBe('ok');
    expect(t.room.stageRetries).toEqual({ date: 1 });
  });
});

describe('#187 autoDecide 단위', () => {
  // 2026-12-05 10:00 KST
  const morning = Date.parse('2026-12-05T01:00:00Z');
  // 2026-12-05 22:30 KST
  const night = Date.parse('2026-12-05T13:30:00Z');

  function bare(): RoomStore {
    const store = new RoomStoreService(logger);
    store.seedFromInvitation('invitation:9', {
      participants: [],
      recentMenu: [],
    } as never);
    return store.getRoom('invitation:9')!;
  }

  it('날짜: 아무도 안 고르면 오늘, 밤 늦으면 내일', () => {
    const r = bare();
    expect(autoDecide(r, 'date', morning)).toMatchObject({
      decidedBy: 'no-vote-default',
      message: '아무도 고르지 않아서 가장 빠른 날(12월 5일)로 정했어요.',
    });
    expect(r.final.date).toBe('26. 12. 05');
    autoDecide(r, 'date', night);
    expect(r.final.date).toBe('26. 12. 06');
  });

  it('날짜: 겹치는 날이 없으면 가장 많이 되는 날, 같으면 빠른 날. 지난 날은 세지 않는다', () => {
    const r = bare();
    r.date = {
      pickedByUser: new Map([
        ['1', ['26. 12. 04', '26. 12. 09', '26. 12. 08']],
        ['2', ['26. 12. 04', '26. 12. 08', '26. 12. 09']],
        ['3', ['26. 12. 04', '26. 12. 07']],
      ]),
    };
    expect(autoDecide(r, 'date', morning)).toMatchObject({
      decidedBy: 'most-available',
      message: '모두 되는 날이 없어서 가장 많이 되는 날(12월 8일)로 정했어요.',
    });
    expect(r.final.date).toBe('26. 12. 08');
  });

  it('시간: 가장 많은 사람이 되는 칸이 이어진 첫 구간', () => {
    const r = bare();
    r.final.date = '26. 12. 20';
    r.time = {
      pickedByUser: new Map([
        ['1', ['11:00–13:00']],
        ['2', ['12:00–14:00']],
        ['3', ['18:00–19:00']],
      ]),
    };
    expect(autoDecide(r, 'time', morning)?.decidedBy).toBe('most-available');
    expect(r.final.time).toBe('12:00–13:00');
  });

  it('시간: 아무도 안 고르면 지나지 않은 식사 시간, 다 지났으면 다음 정각', () => {
    const r = bare();
    r.final.date = '26. 12. 20';
    expect(autoDecide(r, 'time', morning)?.label).toBe('12:00–13:00');
    r.final.date = '26. 12. 05';
    // 오늘 15:10 KST → 저녁
    expect(
      autoDecide(r, 'time', Date.parse('2026-12-05T06:10:00Z'))?.label,
    ).toBe('18:00–19:00');
    // 오늘 20:10 KST → 21:00
    expect(
      autoDecide(r, 'time', Date.parse('2026-12-05T11:10:00Z'))?.message,
    ).toBe('아무도 고르지 않아서 가까운 식사 시간(21:00–22:00)으로 정했어요.');
    // 오늘 23:10 KST → 고를 시간이 없다
    expect(
      autoDecide(r, 'time', Date.parse('2026-12-05T14:10:00Z')),
    ).toBeUndefined();
  });

  it('고른 날짜·시간이 모두 지났으면 아무도 안 골랐다고 하지 않는다', () => {
    const r = bare();
    r.date = { pickedByUser: new Map([['1', ['26. 12. 01', '26. 12. 04']]]) };
    expect(autoDecide(r, 'date', morning)).toMatchObject({
      decidedBy: 'no-vote-default',
      message: '고른 날짜가 모두 지나서 가장 빠른 날(12월 5일)로 정했어요.',
    });
    r.final.date = '26. 12. 05';
    r.time = { pickedByUser: new Map([['1', ['08:00–09:00']]]) };
    expect(autoDecide(r, 'time', morning)).toMatchObject({
      decidedBy: 'no-vote-default',
      message:
        '고른 시간이 모두 지나서 가까운 식사 시간(12:00–13:00)으로 정했어요.',
    });
  });

  it('시간: 정한 날짜에 남은 시간이 없으면 날짜로 돌아가게 판정한다', () => {
    const r = bare();
    const late = Date.parse('2026-12-05T14:10:00Z');
    r.final.date = '26. 12. 05';
    expect(checkStageOutcome(r, 'time', late)).toEqual({
      reason: 'no-time-left',
      retryStage: 'date',
      message: NO_TIME_LEFT_MESSAGE,
    });
    expect(canAutoDecideNow(r, 'time', late)).toBe(false);
    // 지난 날짜도 같다
    r.final.date = '26. 12. 04';
    expect(checkStageOutcome(r, 'time', morning)?.retryStage).toBe('date');
    // 23:30 칸을 고른 사람이 있으면 그 시간으로 정할 수 있다
    r.final.date = '26. 12. 05';
    r.time = { pickedByUser: new Map([['1', ['23:30–24:00']]]) };
    expect(canAutoDecideNow(r, 'time', late)).toBe(true);
    expect(checkStageOutcome(r, 'time', late)?.message).not.toBe(
      NO_TIME_LEFT_MESSAGE,
    );
  });

  it('후보가 없으면 정하지 않는다', () => {
    const r = bare();
    expect(autoDecide(r, 'menu')).toBeUndefined();
    expect(autoDecide(r, 'location-vote')).toBeUndefined();
    expect(autoDecide(r, 'restaurant')).toBeUndefined();
    expect(autoDecide(r, 'location')).toBeUndefined();
    expect(canAutoDecideNow(r, 'menu')).toBe(false);
    expect(canAutoDecideNow(r, 'location-vote')).toBe(false);
    expect(canAutoDecideNow(r, 'date')).toBe(true);
  });

  it('무투표 판정: 고른 것을 모두 지운 사람만 있으면 no-votes', () => {
    const r = bare();
    r.date = { pickedByUser: new Map([['1', []]]) };
    expect(checkStageOutcome(r, 'date')?.reason).toBe('no-votes');
    r.date.pickedByUser.set('2', ['26. 12. 20']);
    expect(checkStageOutcome(r, 'date')?.reason).toBe('no-common-date');
  });

  describe('메뉴 동점 깨기(싫어하는 사람 수 → 메뉴판 순서)', () => {
    function tied(): RoomStore {
      const r = bare();
      r.participants = new Map(
        ['1', '2', '3'].map((u) => [
          u,
          { userId: u, username: u, ready: false } as never,
        ]),
      );
      r.menu = {
        availableMenus: [
          { code: '01016011', label: '연어초밥' }, // 일식
          { code: '02011029', label: '짬뽕' }, // 중식
          { code: '04017001', label: '된장찌개' }, // 한식
        ],
        menuPerUserSelections: new Map([
          ['연어초밥', new Set(['1', '2'])],
          ['짬뽕', new Set(['2', '3'])],
          ['된장찌개', new Set(['1'])],
        ]),
        maxMenusPerUser: 3,
      };
      return r;
    }

    it('싫어하는 사람이 적은 메뉴를 메뉴판 순서보다 먼저 본다', () => {
      const r = tied();
      r.tastes = new Map([['3', { dislikes: ['90010003'] }]]); // 일식 싫어함
      const d = autoDecide(r, 'menu');
      expect(r.final.menu?.label).toBe('짬뽕');
      expect(d).toEqual({
        decidedBy: 'tie-break',
        label: '짬뽕',
        message: '동점이라 싫어하는 사람이 가장 적은 메뉴(짬뽕)로 정했어요.',
      });
    });

    it('직접 입력한 못 먹는 음식도 싫어하는 사람으로 센다', () => {
      const r = tied();
      r.tastes = new Map([['1', { customDislikes: ['연어'] }]]);
      expect(autoDecide(r, 'menu')?.label).toBe('짬뽕');
    });

    it('싫어하는 사람 수가 같으면 메뉴판에서 앞에 있는 메뉴', () => {
      const r = tied();
      r.tastes = new Map([
        ['1', { dislikes: ['90010003'] }],
        ['2', { dislikes: ['90010002'] }],
      ]);
      const d = autoDecide(r, 'menu');
      expect(d?.label).toBe('연어초밥');
      expect(d?.message).toBe(
        '동점이라 메뉴판에서 먼저 나온 메뉴(연어초밥)로 정했어요.',
      );
    });

    it('방을 나간 사람의 취향은 세지 않는다', () => {
      const r = tied();
      r.tastes = new Map([['9', { dislikes: ['90010003'] }]]);
      expect(autoDecide(r, 'menu')?.label).toBe('연어초밥');
    });

    it('동점이 아니면 표가 많은 메뉴로 정한다', () => {
      const r = tied();
      r.menu!.menuPerUserSelections.get('짬뽕')!.add('1');
      expect(autoDecide(r, 'menu')?.label).toBe('짬뽕');
    });
  });

  it('seededIndex 는 범위 안이고 결정적이다', () => {
    for (const n of [1, 2, 3, 7]) {
      const i = seededIndex('invitation:1:menu', n);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(i).toBeLessThan(n);
      expect(seededIndex('invitation:1:menu', n)).toBe(i);
    }
  });
});
