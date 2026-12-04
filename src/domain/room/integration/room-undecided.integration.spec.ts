import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { Server, Socket } from 'socket.io';
import {
  READY_COUNTDOWN_MS,
  RoomStoreService,
} from 'src/domain/room/services/room.service';
import { ServerService } from 'src/domain/room/services/server.service';
import { RoomHandlers } from 'src/domain/room/gateway/room.gateway';
import { MenuService } from 'src/domain/menu/services/menu.service';
import { RestaurantService } from 'src/domain/restaurant/services/restaurant.service';
import { LocationService } from 'src/domain/location/services/location.service';

/**
 * 재리뷰 막힘 항목 회귀 시험 (review/socket/REPORT.md 후속 v2 재리뷰)
 * - V1-4: 아무도 메뉴를 고르지 않았거나 추천이 오기 전에 모두 준비하면 식당 단계로 넘어가지 않는다
 * - V1-1: 동점이면 첫 후보가 확정값으로 남아 잠금 거부·재접속·카운트다운 취소 뒤에 새지 않는다
 * - V1-2: 식당 검색 실패 뒤 첫 성공은 방 전체로 간다. 실패 안내는 한 번만 간다(V1-3)
 * - 장소 투표 초기 상태의 votes 가 JSON 에서 {} 가 되지 않는다
 */
jest.setTimeout(20000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
const serverService = new ServerService(
  new HttpService(axios.create() as never),
);

function seed(store: RoomStoreService, roomId: string, users: string[]) {
  store.seedFromAnnouncement(roomId, {
    announcementId: roomId.split(':')[1],
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: users.map((u) => ({
      userId: u,
      userName: u,
      userProfileImageURL: '',
    })) as never,
    recentMenu: [] as never,
  });
}

type Sent = { to: string; ev: string; payload: any };
function fakeServer() {
  const sent: Sent[] = [];
  const server = {
    to: (to: string) => ({
      emit: (ev: string, payload: unknown) => sent.push({ to, ev, payload }),
    }),
  } as unknown as Server;
  return { server, sent };
}
function fakeClient(id: string) {
  const sent: Array<{ ev: string; payload: any }> = [];
  const client = {
    id,
    emit: (ev: string, payload: unknown) => sent.push({ ev, payload }),
  } as unknown as Socket;
  return { client, sent };
}
function handlers(store: RoomStoreService) {
  const h = new RoomHandlers(quiet as never, store, serverService);
  const { server, sent } = fakeServer();
  h.handleFinalStateResponse(server);
  h.handleInitialStateResponse(server);
  h.handleAutoProgressAnnouncement(server);
  return { h, sent };
}
function menuBoard(selections: Array<[string, string[]]>) {
  return {
    availableMenus: [
      { code: '01', label: '김치찌개' },
      { code: '02', label: '물냉면' },
    ] as never,
    menuPerUserSelections: new Map(
      selections.map(([k, v]) => [k, new Set(v)] as const),
    ),
    maxMenusPerUser: 3,
    selectionDeadline: undefined,
  };
}

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

describe('V1-4 메뉴가 정해지지 않으면 식당 단계로 가지 않는다', () => {
  it('아무도 고르지 않고 모두 준비하면 메뉴 단계에서 다시 고르게 한다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    new MenuService(store);
    const ROOM = 'announcement:911';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    store.getRoom(ROOM)!.menu = menuBoard([]);
    const { sent } = handlers(store);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('menu');
    expect(store.getFinalState(ROOM)!.menu).toBeUndefined();
    expect(sent.filter((s) => s.ev === 'final-state-response')).toHaveLength(0);
    expect(
      sent.filter((s) => s.ev === 'stage-changed').map((s) => s.payload),
    ).toEqual([expect.objectContaining({ stage: 'menu', reason: 'no-votes' })]);
  });

  it('추천이 오기 전에 모두 준비해도 넘어가지 않고, 늦게 온 메뉴판은 메뉴 단계에만 보낸다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const menu = new MenuService(store);
    new RestaurantService(store);
    const ROOM = 'announcement:910';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    jest.spyOn(menu, 'getMenuRecommendation').mockImplementation(async () => {
      await sleep(4000);
      return [{ code: '04017001', label: '된장찌개' }] as never;
    });
    let searches = 0;
    global.fetch = () => {
      searches++;
      return Promise.resolve(new Response('bad', { status: 400 }));
    };
    const { sent } = handlers(store);
    store.getStageState(ROOM);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('menu');
    expect(searches).toBe(0);
    // 추천(4초)이 끝난 뒤까지 기다린다
    await sleep(4500 - (READY_COUNTDOWN_MS + 300));
    // 메뉴 단계에 머물렀으므로 늦게 온 메뉴판이 들어오고 방에 보내진다
    expect(store.getRoom(ROOM)!.menu?.availableMenus.length).toBeGreaterThan(0);
    const boards = sent.filter(
      (s) => s.ev === 'initial-state-response' && s.payload.stage === 'menu',
    );
    expect(boards.length).toBeGreaterThan(0);
  });

  it('단계가 넘어간 뒤 끝난 추천은 메뉴판을 만들지도 보내지도 않는다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const menu = new MenuService(store);
    const ROOM = 'announcement:912';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    jest.spyOn(menu, 'getMenuRecommendation').mockImplementation(async () => {
      await sleep(300);
      return [] as never;
    });
    const { sent } = handlers(store);
    store.getStageState(ROOM);
    store.setStage(ROOM, 'restaurant');
    await sleep(500);
    expect(store.getRoom(ROOM)!.menu).toBeUndefined();
    expect(
      sent.filter(
        (s) => s.ev === 'initial-state-response' && s.payload.stage === 'menu',
      ),
    ).toHaveLength(0);
  });

  it('추천 서버가 답하지 않으면 제한 시간 뒤 기본 메뉴로 메뉴판을 만든다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const menu = new MenuService(store);
    menu.recommendTimeoutMs = 200;
    const ROOM = 'announcement:913';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    global.fetch = ((_: unknown, init?: RequestInit) =>
      new Promise((_r, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new Error(String(init.signal!.reason))),
        ),
      )) as never;
    const started = Date.now();
    const board = await menu.initializeStep(ROOM);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(board.availableMenus.length).toBeGreaterThan(0);
  });
});

describe('V1-1 동점 첫 후보가 확정값으로 남지 않는다', () => {
  it('잠금 거부 응답·카운트다운 취소 뒤·재접속 값에 동점 첫 후보가 없다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    new MenuService(store);
    const ROOM = 'announcement:900';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    const room = store.getRoom(ROOM)!;
    room.menu = menuBoard([
      ['김치찌개', ['1']],
      ['물냉면', ['2']],
    ]);
    const { h, sent } = handlers(store);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    expect(sent.filter((s) => s.ev === 'final-state-response')).toHaveLength(0);
    expect(room.final.menu).toBeUndefined();

    const c = fakeClient('sock-1');
    h.rejectIfLocked(c.client, ROOM, 'pick-menu');
    const finals = c.sent.filter((e) => e.ev === 'final-state-response');
    for (const f of finals) expect(f.payload.finalState.menu).toBeUndefined();

    store.updateParticipantReadyState(ROOM, '2', false);
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('menu');
    expect(store.getFinalState(ROOM)!.menu).toBeUndefined();
  });

  it('단독 1위는 그대로 확정값으로 보낸다', () => {
    const store = new RoomStoreService(quiet as never, serverService);
    new MenuService(store);
    const ROOM = 'announcement:902';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    store.getRoom(ROOM)!.menu = menuBoard([['김치찌개', ['1', '2']]]);
    const { sent } = handlers(store);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    const finals = sent.filter((s) => s.ev === 'final-state-response');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload.finalState.menu.label).toBe('김치찌개');
  });
});

describe('V1-2 식당 검색 실패 뒤 첫 성공은 방 전체로', () => {
  it('실패 안내는 한 번, 다시 시도한 성공은 방 전체로 간다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    // 이 시험은 실패 직후 다시 시도한 성공을 본다. 재검색 간격은 따로 시험한다
    new RestaurantService(store).searchRetryMs = 0;
    const ROOM = 'announcement:901';
    seed(store, ROOM, ['1', '2', '3']);
    store.setStage(ROOM, 'restaurant');
    store.getFinalState(ROOM)!.menu = {
      code: '01',
      label: '김치찌개',
    };
    const { sent } = handlers(store);
    let fail = true;
    global.fetch = async () => {
      await sleep(100);
      if (fail) return new Response('x', { status: 500 });
      return new Response(
        JSON.stringify({
          documents: [{ id: 'r1', place_name: '집', x: '1', y: '2' }],
        }),
        { status: 200 },
      );
    };
    store.getStageState(ROOM);
    store.getStageState(ROOM, 'sock-2');
    store.getStageState(ROOM, 'sock-3');
    await sleep(300);
    const notices = sent.filter(
      (s) => s.ev === 'action-rejected' || s.ev === 'room-notice',
    );
    expect(notices).toHaveLength(1);
    expect(notices[0].to).toBe(ROOM);
    sent.length = 0;

    fail = false;
    store.getStageState(ROOM, 'sock-2');
    await sleep(300);
    const lists = sent.filter((s) => s.ev === 'initial-state-response');
    expect(lists.map((s) => s.to)).toEqual([ROOM]);
    expect(lists[0].payload.initialState.initialRestaurants).toHaveLength(1);

    // 그 다음 재접속은 다시 그 사람에게만 간다
    sent.length = 0;
    store.getStageState(ROOM, 'sock-3');
    await sleep(50);
    expect(
      sent.filter((s) => s.ev === 'initial-state-response').map((s) => s.to),
    ).toEqual(['sock-3']);
  });
});

describe('장소 투표 초기 상태의 votes', () => {
  it('후보별 투표한 사람 배열로 보내 JSON 에서도 보인다', () => {
    const store = new RoomStoreService(quiet as never, serverService);
    new LocationService(store);
    const ROOM = 'announcement:903';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'location-vote');
    store.getRoom(ROOM)!.location = {
      candidates: new Map([
        [
          'c1',
          { id: 'c1', label: '합정', ref: { placeId: '1', query: '합정' } },
        ],
        [
          'c2',
          { id: 'c2', label: '망원', ref: { placeId: '2', query: '망원' } },
        ],
      ]),
      votes: new Map([
        ['c1', new Set(['1', '2'])],
        ['c2', new Set<string>()],
      ]),
      maxCandidates: 5,
    };
    const { sent } = handlers(store);
    store.getStageState(ROOM, 'sock-1');
    const res = sent.find(
      (s) =>
        s.ev === 'initial-state-response' &&
        s.payload.stage === 'location-vote',
    );
    expect(res).toBeDefined();
    const wire = JSON.parse(JSON.stringify(res!.payload));
    expect(wire.initialState.votes).toEqual({ c1: ['1', '2'], c2: [] });
    expect(wire.initialState.voteState).toEqual({ c1: ['1', '2'], c2: [] });
  });
});

describe('재리뷰 N1·N2', () => {
  it('N1: 장소 후보 없이 모두 준비하면 장소 단계에 남는다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const loc = new LocationService(store);
    const ROOM = 'announcement:801';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'location');
    const { sent } = handlers(store);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('location');
    expect(
      sent.filter((s) => s.ev === 'stage-changed').map((s) => s.payload),
    ).toEqual([
      expect.objectContaining({ stage: 'location', reason: 'no-candidates' }),
    ]);

    // 후보를 넣고 다시 모두 준비하면 투표 단계로 간다
    loc.addCandidate({
      roomId: ROOM,
      ref: { placeId: '1', query: '합정' },
      userId: '1',
    });
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('location-vote');
  });

  it('N2: 카운트다운 중 누가 나가 동점이 되면 첫 후보가 확정값으로 남지 않는다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const loc = new LocationService(store);
    const ROOM = 'announcement:802';
    seed(store, ROOM, ['1', '2', '3']);
    store.setStage(ROOM, 'location');
    for (const [name, user] of [
      ['A', '1'],
      ['B', '2'],
    ])
      loc.addCandidate({
        roomId: ROOM,
        ref: { placeId: String(name.charCodeAt(0)), query: name },
        userId: user,
      });
    store.setStage(ROOM, 'location-vote');
    const [a, b] = loc.getCandidates(ROOM);
    loc.voteCandidate(ROOM, a.id, '1');
    loc.voteCandidate(ROOM, a.id, '3');
    loc.voteCandidate(ROOM, b.id, '2');
    handlers(store);
    ['1', '2', '3'].forEach((u) =>
      store.updateParticipantReadyState(ROOM, u, true),
    );
    expect(store.getFinalState(ROOM)!.location?.label).toBe('A');
    store.leaveRoom(ROOM, '3', false);
    expect(store.getFinalState(ROOM)!.location).toBeUndefined();
    await sleep(READY_COUNTDOWN_MS + 300);
    expect(store.getStage(ROOM)).toBe('location-vote');
    expect(store.getFinalState(ROOM)!.location).toBeUndefined();
  });
});
