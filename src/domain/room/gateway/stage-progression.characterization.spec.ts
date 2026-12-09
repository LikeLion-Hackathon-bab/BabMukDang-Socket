import type { Server } from 'socket.io';
import { RoomHandlers } from './room.gateway';
import { RoomStoreService } from '../services/room.service';
import { MeetingSaveError, RoomClosedError } from '../services/server.service';
import type { RoomStore } from '../types/room.type';

/**
 * 단계 자동 진행(모두 준비·마감·다시 고르기·결과 저장)의 지금 동작을 그대로 적어 둔 고정 시험.
 * 방송 이벤트·내부 이벤트·로그를 일어난 순서대로 한 줄씩 모아 스냅샷과 비교한다.
 * 코드를 옮길 때(StageProgression) 이 기록이 한 글자도 달라지지 않아야 한다.
 */
const NOW = Date.UTC(2026, 11, 9, 3, 0, 0);

type Line = [string, ...unknown[]];

function setup(kind: 'announcement' | 'invitation', stage: string) {
  const lines: Line[] = [];
  const logger = {
    log: (m: string) => lines.push(['log', m]),
    warn: (m: string) => lines.push(['warn', m]),
    error: (m: string) => lines.push(['error', m]),
  };
  const store = new RoomStoreService(logger as never, {} as never);
  store.stageTimerMs = 60_000;
  store.lastStageGraceMs = 30_000;
  const roomId = kind === 'invitation' ? 'invitation:7' : 'announcement:7';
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
  const emitter = store.getEventEmitter();
  const origEmit = emitter.emit.bind(emitter);
  emitter.emit = ((ev: string, payload: unknown) => {
    lines.push(['internal', ev, payload]);
    return origEmit(ev, payload);
  }) as typeof emitter.emit;
  const save = jest.fn().mockResolvedValue(undefined);
  const handlers = new RoomHandlers(logger as never, store, {
    saveConfirmedRestaurant: save,
    saveInvitationResult: save,
  } as never);
  const server = {
    to: (target: string) => ({
      emit: (ev: string, payload?: unknown) =>
        lines.push(['emit', target, ev, payload]),
    }),
  } as unknown as Server;
  if (kind === 'invitation') handlers.handleAutoProgressInvitation(server);
  else handlers.handleAutoProgressAnnouncement(server);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const complete = async (extra: Record<string, unknown> = {}) => {
    emitter.emit('ready-state-completed', {
      roomId,
      stage: store.getStage(roomId),
      ...extra,
    });
    await flush();
  };
  const deadline = async () => {
    emitter.emit('stage-deadline', {
      roomId,
      stage: store.getStage(roomId),
      stageSeq: store.getStageSeq(roomId),
    });
    await flush();
  };
  const room = store.getRoom(roomId)!;
  const readyAll = (ids: string[]) => {
    for (const p of room.participants.values())
      p.ready = ids.includes(String(p.userId));
  };
  // Map·Set 은 스냅샷에 순서대로 남게 배열로 바꾼다
  const transcript = () =>
    JSON.parse(
      JSON.stringify(lines, (_k, v: unknown) =>
        v instanceof Map
          ? { map: Array.from(v.entries()) }
          : v instanceof Set
            ? { set: Array.from(v) }
            : v,
      ),
    ) as unknown;
  return {
    store,
    roomId,
    room,
    lines,
    save,
    emitter,
    complete,
    deadline,
    readyAll,
    transcript,
  };
}

function menuTie(room: RoomStore) {
  room.menu = {
    availableMenus: [
      { code: 'a', label: '초밥' },
      { code: 'b', label: '국밥' },
    ],
    menuPerUserSelections: new Map([
      ['초밥', new Set(['1', '2'])],
      ['국밥', new Set(['3', '4'])],
    ]),
    maxMenusPerUser: 1,
  };
}

function restaurants(room: RoomStore, picks: Array<[string, string]>) {
  room.restaurant = {
    candidateIds: ['r1', 'r2'],
    restaurantUserList: new Map(picks),
  };
}

let stores: RoomStoreService[] = [];

beforeEach(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'nextTick',
      'queueMicrotask',
    ],
  });
  stores = [];
});

afterEach(async () => {
  // Date 를 멈춰 두었으니 저장 대기(transition)를 기다리지 않게 먼저 시계를 돌려놓는다
  jest.useRealTimers();
  for (const s of stores) {
    for (const id of s.getAllRooms().keys()) s.endTransition(id);
    await s.onModuleDestroy();
  }
});

function track<T extends { store: RoomStoreService }>(t: T): T {
  stores.push(t.store);
  return t;
}

describe('단계 자동 진행 고정 시험', () => {
  it('리스너는 이벤트마다 하나씩 건다', () => {
    const t = track(setup('announcement', 'location'));
    expect(t.emitter.listenerCount('ready-state-completed')).toBe(1);
    expect(t.emitter.listenerCount('stage-deadline')).toBe(1);
  });

  it('모두 준비: 장소 후보가 있으면 다음 단계로 넘긴다', async () => {
    const t = track(setup('announcement', 'location'));
    t.room.location = {
      candidates: new Map([
        ['c1', { id: 'c1', label: '장소1', ref: { placeId: 'c1' } }],
      ]),
      votes: new Map(),
      maxCandidates: 20,
    };
    t.readyAll(['1', '2', '3', '4']);
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('location-vote');
    expect(t.transcript()).toMatchSnapshot();
  });

  it('모두 준비: 장소 후보가 없으면 같은 단계를 다시 한다', async () => {
    const t = track(setup('announcement', 'location'));
    await t.complete();
    expect(t.transcript()).toMatchSnapshot();
  });

  it('지난 단계 완료와 겹친 완료는 무시한다', async () => {
    const t = track(setup('announcement', 'location'));
    t.emitter.emit('ready-state-completed', {
      roomId: t.roomId,
      stage: 'menu',
    });
    t.emitter.emit('ready-state-completed', {
      roomId: 'invitation:7',
      stage: 'location',
    });
    t.store.beginTransition(t.roomId);
    await t.complete();
    expect(t.transcript()).toMatchSnapshot();
  });

  it('메뉴 동점: 한 번 다시 고르고, 두 번째는 자동으로 정한다', async () => {
    const t = track(setup('announcement', 'menu'));
    menuTie(t.room);
    await t.complete();
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    expect(t.transcript()).toMatchSnapshot();
  });

  it('초대 시간: 공통 시간이 없으면 날짜로 돌아간다', async () => {
    const t = track(setup('invitation', 'time'));
    t.room.final.date = '2026-12-20';
    t.room.time = {
      pickedByUser: new Map([
        ['1', ['12:00']],
        ['2', ['13:00']],
      ]),
    };
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('date');
    expect(t.transcript()).toMatchSnapshot();
  });

  it('식당 확정: 저장 뒤 finish, finish 에서 모두 준비하면 meeting-saved 후 방을 지운다', async () => {
    const t = track(setup('announcement', 'restaurant'));
    restaurants(t.room, [['1', 'r1']]);
    t.room.final.restaurant = {
      id: 'r1',
      label: '초밥 식당',
      ref: { placeId: 'r1' },
    };
    await t.complete();
    expect(t.save).toHaveBeenCalledTimes(1);
    expect(t.store.getStage(t.roomId)).toBe('finish');
    await t.complete();
    expect(t.store.getRoom(t.roomId)).toBeUndefined();
    expect(t.transcript()).toMatchSnapshot();
  });

  it('저장 실패: 단계를 넘기지 않고 meeting-save-failed 를 보낸다', async () => {
    const t = track(setup('announcement', 'restaurant'));
    t.room.final.restaurant = {
      id: 'r1',
      label: '초밥 식당',
      ref: { placeId: 'r1' },
    };
    restaurants(t.room, [['1', 'r1']]);
    t.save.mockRejectedValueOnce(new Error('offline'));
    await t.complete();
    t.save.mockRejectedValueOnce(new MeetingSaveError('incomplete', 'x'));
    await t.complete();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    expect(t.store.isLocked(t.roomId)).toBe(false);
    expect(t.transcript()).toMatchSnapshot();
  });

  it('Spring 이 방을 닫으면 방을 닫는다', async () => {
    const t = track(setup('announcement', 'restaurant'));
    t.room.final.restaurant = {
      id: 'r1',
      label: '초밥 식당',
      ref: { placeId: 'r1' },
    };
    restaurants(t.room, [['1', 'r1']]);
    t.save.mockRejectedValueOnce(new RoomClosedError('gone', 404));
    await t.complete();
    expect(t.store.getRoom(t.roomId)).toBeUndefined();
    expect(t.transcript()).toMatchSnapshot();
  });

  it('마감: 아무도 없으면 멈추고, 있으면 고른 것으로 넘긴다', async () => {
    const t = track(setup('announcement', 'location'));
    t.store.startStageClock(t.roomId);
    await t.deadline();
    t.store.noteConnected(t.roomId);
    t.room.location = {
      candidates: new Map([
        ['c1', { id: 'c1', label: '장소1', ref: { placeId: 'c1' } }],
      ]),
      votes: new Map(),
      maxCandidates: 20,
    };
    await t.deadline();
    expect(t.store.getStage(t.roomId)).toBe('location-vote');
    // 다른 방·지난 단계 마감은 무시한다
    t.emitter.emit('stage-deadline', {
      roomId: 'invitation:7',
      stage: 'location-vote',
      stageSeq: 1,
    });
    t.emitter.emit('stage-deadline', {
      roomId: t.roomId,
      stage: 'location',
      stageSeq: 1,
    });
    expect(t.transcript()).toMatchSnapshot();
  });

  it('마감: 잠긴 방은 잠시 뒤 다시 본다', async () => {
    const t = track(setup('announcement', 'menu'));
    t.store.noteConnected(t.roomId);
    t.store.beginTransition(t.roomId);
    await t.deadline();
    expect(t.transcript()).toMatchSnapshot();
  });

  it('마지막 단계 마감: 유예 → 절반 이상 준비면 준비한 사람 기준으로 정한다', async () => {
    const t = track(setup('announcement', 'restaurant'));
    t.store.noteConnected(t.roomId);
    t.store.startStageClock(t.roomId);
    restaurants(t.room, [
      ['1', 'r1'],
      ['2', 'r2'],
    ]);
    await t.deadline();
    t.readyAll(['2', '3']);
    await t.deadline();
    expect(t.store.getStage(t.roomId)).toBe('finish');
    expect(t.transcript()).toMatchSnapshot();
  });

  it('마지막 단계 마감: 유예 뒤 준비가 모자라면 멈추고 안내한다', async () => {
    const t = track(setup('announcement', 'restaurant'));
    t.store.noteConnected(t.roomId);
    t.store.startStageClock(t.roomId);
    restaurants(t.room, [['1', 'r1']]);
    await t.deadline();
    t.readyAll(['1']);
    await t.deadline();
    t.room.restaurant = undefined;
    await t.deadline();
    expect(t.store.getStage(t.roomId)).toBe('restaurant');
    expect(t.transcript()).toMatchSnapshot();
  });
});
