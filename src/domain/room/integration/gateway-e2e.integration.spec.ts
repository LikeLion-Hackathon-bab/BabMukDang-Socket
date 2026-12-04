/**
 * 게이트웨이 E2E: 실제 AppModule + socket.io-client 3명으로 공고·초대 방을 처음부터 끝까지 진행한다.
 * 외부 의존(Spring, 메뉴 추천 AI, 카카오 로컬)은 이 파일 안의 가짜 HTTP 서버로 대신한다.
 *
 *  (g1) 공고: 대기 → 장소 → 장소 투표(동점 → 재투표) → 메뉴 제외 → 메뉴(동점 → 재투표)
 *       → 식당(동점 → 재투표) → Spring 저장 → finish. 3명이 같은 순간에 투표·준비한다.
 *  (g2) 메뉴 투표 중 한 명이 끊겼다 붙으면 단계·후보·남의 표를 다시 받고, 준비가 풀리며,
 *       돌아와서 투표해 진행할 수 있다.
 *  (g3) 카운트다운(READY_COUNTDOWN_MS) 중 한 명이 준비를 풀면 단계가 넘어가지 않는다.
 *  (g4) 초대: 날짜 → 시간 → 장소 → … → 식당 → KST 오프셋 시각으로 Spring 저장 → finish
 *  (g5) 초대: 공통 날짜 없음 → 날짜 단계 유지·안내, 고친 뒤 진행
 *  (g6) D1 회귀: 떨어진 두 시간대를 고른 사람이 안 되는 시간은 확정되지 않는다(공통 없음 → 날짜부터 다시)
 *  (g7) D2 회귀: 카카오 검색이 실패해도 식당 단계 초기 상태(빈 목록)와 안내가 온다
 */
import type { INestApplication } from '@nestjs/common';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  allReadyAndAdvance,
  bootApp,
  connected,
  connectUser,
  FakeSpring,
  QA_ENV,
  type QaClient,
  seedAnnouncement,
  sleep,
} from './harness';

jest.setTimeout(120_000);

type StageChanged = {
  stage: string;
  reason?: string;
  message?: string;
};
type Cand = {
  id: string;
  label: string;
  ref: { lat: number; lng: number };
};
type Menu = { code: string; label: string };
type Restaurant = { id: string; name: string; place_name?: string };
type FinalRestaurant = { id: string; label: string; ref?: unknown };
type Final = {
  location?: Cand;
  menu?: Menu;
  restaurant?: FinalRestaurant;
  date?: string;
  time?: string;
};
type Initial<T> = { roomId?: string; stage?: string; initialState?: T };

/** 메뉴 추천 AI(/v1/recommend) 와 카카오 로컬(/v2/local/search/keyword) 대역 */
class FakeUpstreams {
  recommendCalls: Array<Record<string, unknown>> = [];
  kakaoQueries: URLSearchParams[] = [];
  kakaoFail = false;
  recommendations: Menu[] = [
    { code: '04017001', label: '된장찌개' },
    { code: '00000000', label: '식별불가' }, // 음식 아님 → 투표에서 빠져야 함
    { code: '10012003', label: '돈가스' },
    { code: '02011029', label: '짬뽕' },
    { code: '01015010', label: '제육덮밥' },
    { code: '02011013', label: '물냉면' },
    { code: '08014001', label: '떡볶이' },
    { code: '01016011', label: '연어초밥' },
  ];
  restaurants = [
    { id: 'r1', place_name: '마포 돈가스', x: '126.91', y: '37.55' },
    { id: 'r2', place_name: '합정 돈가스', x: '126.92', y: '37.54' },
    { id: 'r3', place_name: '망원 돈가스', x: '126.90', y: '37.556' },
  ];
  private server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      res.setHeader('content-type', 'application/json');
      if (url.pathname === '/v1/recommend') {
        this.recommendCalls.push(
          JSON.parse(body || '{}') as Record<string, unknown>,
        );
        return res.end(
          JSON.stringify({ recommendations: this.recommendations }),
        );
      }
      if (url.pathname === '/v2/local/search/keyword') {
        this.kakaoQueries.push(url.searchParams);
        if (this.kakaoFail) {
          res.statusCode = 500;
          return res.end('{}');
        }
        return res.end(
          JSON.stringify({
            documents: this.restaurants.map((r) => ({
              ...r,
              address_name: '서울 마포구',
              category_name: '음식점 > 일식 > 돈까스',
              distance: '100',
            })),
            meta: { total_count: this.restaurants.length },
          }),
        );
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

let seq = 0;
// 시간 고르기는 오늘 지난 시각을 막는다(F62). 날짜를 고정하면 그날이 지난 뒤 시험이 깨지므로
// 한국 날짜 기준 며칠 뒤로 잡는다. D2 < D3 < D4 < D5.
const kstDayAfter = (days: number) =>
  new Date(Date.now() + 9 * 3600_000 + days * 86400_000)
    .toISOString()
    .slice(0, 10);
const [D2, D3, D4, D5] = [3, 4, 5, 6].map(kstDayAfter);
const newRoomId = () => `${(Date.now() % 100000) * 10 + (seq++ % 10)}`;

/** 같은 순간(같은 이벤트 루프 차례)에 3명이 보낸다 */
function emitTogether(
  clients: QaClient[],
  ev: string,
  payloadOf: (c: QaClient, i: number) => unknown,
) {
  clients.forEach((c, i) => c.socket.emit(ev, payloadOf(c, i)));
}

async function allReadyExpectRetry(
  clients: QaClient[],
  stage: string,
  reason: string,
): Promise<StageChanged[]> {
  const since = Date.now();
  emitTogether(clients, 'ready-state', () => ({ isReady: true }));
  return Promise.all(
    clients.map((c) =>
      c.waitFor<StageChanged>(
        'stage-changed',
        (p) => p.stage === stage && p.reason === reason,
        9000,
        since,
      ),
    ),
  );
}

function waitInitial<T>(c: QaClient, stage: string, since: number) {
  return c.waitFor<Initial<T>>(
    'initial-state-response',
    (p) => p?.stage === stage && !!p.initialState,
    9000,
    since,
  );
}

async function seedInvitation(
  port: number,
  invitationId: string,
  userIds: string[],
): Promise<number> {
  const res = await fetch(
    `http://127.0.0.1:${port}/api/invitation/${invitationId}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      },
      body: JSON.stringify({
        invitationId,
        participants: userIds.map((u) => ({
          userId: u,
          username: `user${u}`,
          userProfileImageURL: '',
        })),
        recentMenu: userIds.map((u) => ({ userId: u, menu: [] })),
      }),
    },
  );
  return res.status;
}

/** 장소 3곳 추가 → 장소 투표 단계로. 후보 목록을 돌려준다 */
async function addPlacesAndGoVote(clients: QaClient[]): Promise<Cand[]> {
  for (const [i, c] of clients.entries()) {
    // 지도에서 찍은 점(사용자가 정한 좌표). 110m 씩 떨어져 서로 다른 후보다
    c.socket.emit('add-location-candidate', {
      ref: { lat: 37.55 + i / 1000, lng: 126.91 },
    });
    await sleep(30);
  }
  await clients[0].waitFor<Cand[]>(
    'location-candidate-added',
    (l) => l.length === clients.length,
  );
  const since = Date.now();
  await allReadyAndAdvance(clients, 'location-vote');
  const init = await waitInitial<{ candidates: Cand[] }>(
    clients[0],
    'location-vote',
    since,
  );
  return init.initialState!.candidates;
}

describe('게이트웨이 E2E (socket.io-client 3명)', () => {
  const users = ['21', '22', '23'];
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  let spring: FakeSpring;
  let upstreams: FakeUpstreams;

  beforeAll(async () => {
    spring = new FakeSpring();
    upstreams = new FakeUpstreams();
    process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
    const up = await upstreams.start();
    process.env.FOOD_RECOMMEND_SERVER = up;
    process.env.KAKAO_LOCAL_BASE_URL = up;
    process.env.KAKAO_REST_KEY = 'qa-kakao';
    delete process.env.REDIS_URL;
    const booted = await bootApp(0);
    app = booted.app;
    port = booted.port;
  });
  let port = 0;

  afterEach(() => {
    clients.forEach((c) => c.close());
    clients = [];
    upstreams.kakaoFail = false;
  });

  afterAll(async () => {
    if (app) await app.close();
    await spring.stop();
    await upstreams.stop();
  });

  async function join(roomId: string, ns = 'announcement') {
    clients = users.map((u) => connectUser(port, u, roomId, ns));
    await Promise.all(clients.map((c) => connected(c)));
    await Promise.all(
      clients.map((c) =>
        c.waitFor<{ stage: string }>(
          'stage-changed',
          (p) => p.stage === 'waiting',
        ),
      ),
    );
  }

  it('(g1) 공고 전체 흐름: 동시 투표, 장소·메뉴·식당 동점 재투표, Spring 저장 후 finish', async () => {
    const roomId = newRoomId();
    // 메뉴 제외는 최근 먹은 메뉴에서만 고를 수 있다
    expect(
      await seedAnnouncement(port, roomId, users, {
        recentMenu: { [users[0]]: [{ code: '04017001', label: '된장찌개' }] },
      }),
    ).toBe(201);
    await join(roomId);
    const [a, b, c] = clients;

    await allReadyAndAdvance(clients, 'location');
    const cands = await addPlacesAndGoVote(clients);
    expect(cands).toHaveLength(3);
    expect(new Set(cands.map((x) => x.ref.lat)).size).toBe(3);

    // --- 장소: 1·1·1 동점 → 재투표 안내, 같은 단계, 준비 해제
    emitTogether(clients, 'vote-location', (_c, i) => ({
      candidateId: cands[i].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) =>
        cands.every((x) => (p.voteState[x.id] ?? []).length === 1) &&
        Object.values(p.voteState).flat().length === 3,
    );
    const tie = await allReadyExpectRetry(clients, 'location-vote', 'tie');
    expect(tie[0].message).toContain('동점');
    await c.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 0,
    );

    // 재투표: b·c 가 a 의 장소로 바꾼다(한 사람 한 표, 이전 표는 빠짐)
    const winner = cands[0];
    emitTogether([b, c], 'vote-location', () => ({ candidateId: winner.id }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[winner.id] ?? []).length === 3,
    );
    let since = Date.now();
    await allReadyAndAdvance(clients, 'exclude-menu');
    const afterLocation = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.location?.id === winner.id,
      9000,
      since,
    );
    expect(afterLocation.finalState.location!.ref).toEqual(winner.ref);

    // --- 메뉴 제외: a 가 된장찌개를 뺀다 → 투표 후보에서 빠지고 추천 요청에 실린다
    a.socket.emit('exclude-menu', { code: '04017001', label: '된장찌개' });
    await b.waitFor('menu-exclusion-updated');
    since = Date.now();
    await allReadyAndAdvance(clients, 'menu');
    const menuInit = await waitInitial<{ availableMenus: Menu[] }>(
      c,
      'menu',
      since,
    );
    const menus = menuInit.initialState!.availableMenus;
    const labels = menus.map((m) => m.label);
    expect(labels).toHaveLength(6);
    expect(labels).not.toContain('된장찌개');
    expect(labels).not.toContain('식별불가');
    expect(new Set(labels).size).toBe(6);
    const recommendBody = upstreams.recommendCalls.at(-1)!;
    expect((recommendBody.user_ids as string[]).sort()).toEqual(users);
    expect(JSON.stringify(recommendBody.exclude_menus)).toContain('된장찌개');

    // --- 메뉴: 서로 다른 메뉴 하나씩(1·1·1) → 동점
    emitTogether(clients, 'pick-menu', (_c, i) => ({ menuId: labels[i] }));
    await b.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) => l.reduce((n, x) => n + x.selectedUsers.length, 0) === 3,
    );
    await allReadyExpectRetry(clients, 'menu', 'tie');

    // 재투표: b 는 자기 표를 거두고(토글) a 의 메뉴로, c 도 a 의 메뉴 추가 → 2·0·1… 단독 1위
    const menuWinner = labels[0];
    b.socket.emit('pick-menu', { menuId: labels[1] }); // 취소
    b.socket.emit('pick-menu', { menuId: menuWinner });
    c.socket.emit('pick-menu', { menuId: menuWinner });
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === menuWinner)?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(clients, 'restaurant');
    const finalMenu = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.menu?.label === menuWinner,
      9000,
      since,
    );
    expect(finalMenu.finalState.menu!.label).toBe(menuWinner);

    // --- 식당: 확정 메뉴·장소 좌표로 검색한다
    const restInit = await waitInitial<{ initialRestaurants: Restaurant[] }>(
      b,
      'restaurant',
      since,
    );
    const rests = restInit.initialState!.initialRestaurants;
    expect(rests.map((r) => r.id)).toEqual(['r1', 'r2', 'r3']);
    const q = upstreams.kakaoQueries.at(-1)!;
    expect(q.get('query')).toBe(menuWinner);
    expect(Number(q.get('x'))).toBeCloseTo(winner.ref.lng);
    expect(Number(q.get('y'))).toBeCloseTo(winner.ref.lat);

    // 1·1·1 동점이면 Spring 에 저장하지 않는다
    emitTogether(clients, 'pick-restaurant', (_c, i) => ({
      restaurantId: rests[i].id,
    }));
    await c.waitFor<unknown[]>(
      'restaurant-pick-updated',
      (l) => Array.isArray(l) && l.length === 3,
    );
    const callsBefore = spring.calls.length;
    await allReadyExpectRetry(clients, 'restaurant', 'tie');
    expect(spring.calls.length).toBe(callsBefore);

    // 재투표: c 가 b 의 식당으로 → r2 단독 1위(2표)
    c.socket.emit('pick-restaurant', { restaurantId: 'r2' });
    await a.waitFor<Array<{ userId: string; restaurantId: string }>>(
      'restaurant-pick-updated',
      (l) =>
        l.find((x) => x.userId === '23')?.restaurantId === 'r2' &&
        l.filter((x) => x.restaurantId === 'r2').length === 2,
    );
    // 친구들에게 보일 이름은 사람이 직접 적는다(#176)
    a.socket.emit('name-restaurant', {
      restaurantId: 'r2',
      name: '합정 돈가스',
    });
    await b.waitFor('restaurant-names-updated');
    since = Date.now();
    await allReadyAndAdvance(clients, 'finish');
    const done = await c.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.restaurant?.id === 'r2',
      9000,
      since - 5000,
    );
    expect(done.finalState.restaurant!.label).toBe('합정 돈가스');
    expect(JSON.stringify(done.finalState)).not.toContain('126.92');
    const saved = spring.calls.filter((x) => x.id === roomId);
    expect(saved).toHaveLength(1);
    expect(saved[0].restaurant).toBe('합정 돈가스');
    // finish 전이는 각자 정확히 한 번
    for (const cl of clients)
      expect(
        cl
          .of('stage-changed')
          .filter((p) => (p as StageChanged).stage === 'finish'),
      ).toHaveLength(1);

    // finish 에서 모두 준비 → meeting-saved
    since = Date.now();
    emitTogether(clients, 'ready-state', () => ({ isReady: true }));
    await Promise.all(
      clients.map((cl) => cl.waitFor('meeting-saved', undefined, 9000, since)),
    );
  });

  it('(g2) 메뉴 투표 중 재접속: 단계·후보·남의 표를 다시 받고 준비가 풀리며, 이어서 진행된다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(port, roomId, users)).toBe(201);
    await join(roomId);
    const [a, b, c] = clients;
    await allReadyAndAdvance(clients, 'location');
    const cands = await addPlacesAndGoVote(clients);
    emitTogether(clients, 'vote-location', () => ({
      candidateId: cands[1].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[1].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(clients, 'exclude-menu');
    let since = Date.now();
    await allReadyAndAdvance(clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(a, 'menu', since)
    ).initialState!.availableMenus.map((m) => m.label);

    // c 가 먼저 준비한 상태에서 끊긴다
    since = Date.now();
    c.socket.emit('ready-state', { isReady: true });
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 1,
      5000,
      since,
    );
    c.socket.disconnect();
    await a.waitFor('leave-room', undefined, 5000, Date.now() - 50);

    // 끊긴 동안 a·b 가 투표
    emitTogether([a, b], 'pick-menu', () => ({ menuId: labels[2] }));
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[2])?.selectedUsers.length ?? 0) ===
        2,
    );

    // 다시 붙기
    since = Date.now();
    c.socket.connect();
    await connected(c);
    const stage = await c.waitFor<StageChanged>(
      'stage-changed',
      () => true,
      5000,
      since,
    );
    expect(stage.stage).toBe('menu');
    const re = await waitInitial<{
      availableMenus: Menu[];
      menuPerUserSelections: Array<{ menuId: string; selectedUsers: string[] }>;
    }>(c, 'menu', since);
    expect(re.initialState!.availableMenus.map((m) => m.label)).toEqual(labels);
    const sel = re.initialState!.menuPerUserSelections.find(
      (x) => x.menuId === labels[2],
    );
    expect(sel?.selectedUsers.sort()).toEqual(['21', '22']);
    // 준비했던 c 가 재접속하면 남은 사람에게 준비 0 이 간다(S4)
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 0,
      5000,
      since,
    );

    // 돌아와서 투표하고 진행
    c.socket.emit('pick-menu', { menuId: labels[2] });
    await b.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[2])?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(clients, 'restaurant');
    const fin = await c.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.menu?.label === labels[2],
      9000,
      since,
    );
    expect(fin.finalState.menu!.label).toBe(labels[2]);
  });

  it('(g3) 카운트다운 중 한 명이 준비를 풀면 단계가 넘어가지 않고, 다시 모두 준비하면 넘어간다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(port, roomId, users)).toBe(201);
    await join(roomId);
    const [a, b] = clients;
    const since = Date.now();
    emitTogether(clients, 'ready-state', () => ({ isReady: true }));
    await a.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 3,
    );
    await sleep(800);
    b.socket.emit('ready-state', { isReady: false });
    await sleep(3500);
    for (const cl of clients)
      expect(
        cl.events.filter(
          (e) =>
            e.ev === 'stage-changed' &&
            e.at >= since &&
            (e.args[0] as StageChanged).stage === 'location',
        ),
      ).toHaveLength(0);
    await allReadyAndAdvance(clients, 'location');
  });

  it('(g4) 초대 전체 흐름: 날짜·시간 교집합 → 장소 → 메뉴 → 식당 → KST 시각으로 저장 후 finish', async () => {
    const invitationId = '3'; // FakeSpring.acceptedInvitations
    spring.invitationStored.delete(invitationId);
    expect(await seedInvitation(port, invitationId, users)).toBe(201);
    await join(invitationId, 'invitation');
    const [a, b, c] = clients;
    await allReadyAndAdvance(clients, 'date');

    a.socket.emit('pick-dates', { dates: [D3, D4] });
    b.socket.emit('pick-dates', { dates: [D4, D5] });
    c.socket.emit('pick-dates', { dates: [D2, D4] });
    await a.waitFor<unknown>(
      'date-updated',
      (p) => JSON.stringify(p).split(D4).length - 1 >= 3,
    );
    await allReadyAndAdvance(clients, 'time');

    // F59: 12–14 와 13–15 의 교집합 → 13:00–14:00
    a.socket.emit('pick-times', { times: ['12:00–14:00'] });
    b.socket.emit('pick-times', { times: ['13:00–15:00'] });
    c.socket.emit('pick-times', { times: ['11:00–16:00'] });
    await a.waitFor<unknown>('time-updated', (p) =>
      JSON.stringify(p).includes('11:00–16:00'),
    );
    let since = Date.now();
    await allReadyAndAdvance(clients, 'location');
    const afterTime = await b.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.time === '13:00–14:00',
      9000,
      since,
    );
    expect(afterTime.finalState.date).toBe(D4);

    const cands = await addPlacesAndGoVote(clients);
    emitTogether(clients, 'vote-location', () => ({
      candidateId: cands[2].id,
    }));
    await a.waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[2].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(clients, 'exclude-menu');
    since = Date.now();
    await allReadyAndAdvance(clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(a, 'menu', since)
    ).initialState!.availableMenus.map((m) => m.label);
    emitTogether(clients, 'pick-menu', () => ({ menuId: labels[1] }));
    await a.waitFor<Array<{ menuId: string; selectedUsers: string[] }>>(
      'menu-pick-updated',
      (l) =>
        (l.find((x) => x.menuId === labels[1])?.selectedUsers.length ?? 0) ===
        3,
    );
    since = Date.now();
    await allReadyAndAdvance(clients, 'restaurant');
    await waitInitial(a, 'restaurant', since);
    emitTogether(clients, 'pick-restaurant', () => ({ restaurantId: 'r3' }));
    await c.waitFor<unknown[]>(
      'restaurant-pick-updated',
      (l) => Array.isArray(l) && l.length === 3,
    );
    await allReadyAndAdvance(clients, 'finish');

    const calls = spring.invitationCalls.filter((x) => x.id === invitationId);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      meetingAt: `${D4}T13:00:00+09:00`,
      // 대체 글자만 보낸다. 지도에서 찍은 곳·이름을 안 적은 식당(#176)
      location: '지도에서 고른 위치',
      restaurant: `${labels[1]} 식당`,
      locationRef: cands[2].ref,
      restaurantRef: {
        placeId: 'r3',
        placeUrl: 'https://place.map.kakao.com/r3',
        query: labels[1],
        group: 'FD6',
        near: cands[2].ref,
      },
    });
  });

  it('(g5) 초대: 공통 날짜가 없으면 날짜 단계에 남아 안내하고, 고친 뒤 진행한다', async () => {
    const invitationId = '3';
    // 앞 시험의 방이 finish 로 끝났다. 새로 시드하면 새 방이다(finish 에서 모두 준비하지 않았으면 지운다)
    await fetch(
      `http://127.0.0.1:${port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(port, invitationId, users)).toBe(201);
    await join(invitationId, 'invitation');
    const [a, b, c] = clients;
    await allReadyAndAdvance(clients, 'date');
    a.socket.emit('pick-dates', { dates: [D3] });
    b.socket.emit('pick-dates', { dates: [D4] });
    c.socket.emit('pick-dates', { dates: [D3, D4] });
    await sleep(200);
    const retry = await allReadyExpectRetry(clients, 'date', 'no-common-date');
    expect(retry[0].message).toContain('날짜');
    b.socket.emit('pick-dates', { dates: [D3, D4] });
    await sleep(200);
    const since = Date.now();
    await allReadyAndAdvance(clients, 'time');
    const fin = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => p?.finalState?.date === D3,
      9000,
      since,
    );
    expect(fin.finalState.date).toBe(D3);
  });

  it('(g6) D1 회귀: 12–13·17–18 을 고른 사람과 15–16 을 고른 사람의 공통 시간은 없어야 한다', async () => {
    const invitationId = '3';
    await fetch(
      `http://127.0.0.1:${port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(port, invitationId, users)).toBe(201);
    await join(invitationId, 'invitation');
    const [a, b, c] = clients;
    await allReadyAndAdvance(clients, 'date');
    emitTogether(clients, 'pick-dates', () => ({ dates: [D3] }));
    await sleep(200);
    await allReadyAndAdvance(clients, 'time');
    a.socket.emit('pick-times', { times: ['12:00–13:00', '17:00–18:00'] });
    b.socket.emit('pick-times', { times: ['15:00–16:00'] });
    c.socket.emit('pick-times', { times: ['09:00–21:00'] });
    await sleep(200);
    // 기대: a 는 15–16 에 안 되므로 공통 시간 없음 → 날짜 단계로(F60)
    const since = Date.now();
    emitTogether(clients, 'ready-state', () => ({ isReady: true }));
    const next = await a.waitFor<StageChanged>(
      'stage-changed',
      () => true,
      9000,
      since,
    );
    expect({ stage: next.stage, reason: next.reason }).toEqual({
      stage: 'date',
      reason: 'no-common-time',
    });
  });

  it('(g7) D2 회귀: 식당 검색이 실패해도 식당 단계 초기 상태(빈 목록이라도)가 와야 한다', async () => {
    const roomId = newRoomId();
    expect(await seedAnnouncement(port, roomId, users)).toBe(201);
    await join(roomId);
    await allReadyAndAdvance(clients, 'location');
    const cands = await addPlacesAndGoVote(clients);
    emitTogether(clients, 'vote-location', () => ({
      candidateId: cands[0].id,
    }));
    await clients[0].waitFor<{ voteState: Record<string, string[]> }>(
      'location-vote-updated',
      (p) => (p.voteState[cands[0].id] ?? []).length === 3,
    );
    await allReadyAndAdvance(clients, 'exclude-menu');
    let since = Date.now();
    await allReadyAndAdvance(clients, 'menu');
    const labels = (
      await waitInitial<{ availableMenus: Menu[] }>(clients[0], 'menu', since)
    ).initialState!.availableMenus.map((m) => m.label);
    emitTogether(clients, 'pick-menu', () => ({ menuId: labels[0] }));
    await sleep(200);
    upstreams.kakaoFail = true;
    since = Date.now();
    await allReadyAndAdvance(clients, 'restaurant');
    // 기대: 빈 목록이라도 초기 상태(또는 오류 안내)가 와서 화면이 멈추지 않는다
    const init = await waitInitial<{ initialRestaurants: unknown[] }>(
      clients[0],
      'restaurant',
      since,
    );
    expect(init.initialState!.initialRestaurants).toEqual([]);
    const notice = await clients[0].waitFor<{ reason: string }>(
      'action-rejected',
      (p) => p.reason === 'search-failed',
      5000,
      since,
    );
    expect(notice.reason).toBe('search-failed');
  });
  it('(g8) 보안 검토: 숫자·긴 값이 든 이벤트는 거부되고 방은 멈추지 않는다', async () => {
    const invitationId = '3';
    await fetch(
      `http://127.0.0.1:${port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(port, invitationId, users)).toBe(201);
    await join(invitationId, 'invitation');
    const [a, b] = clients;
    const rejected = (since: number) =>
      a.waitFor<{ reason: string }>(
        'action-rejected',
        (p) => p?.reason === 'invalid',
        3000,
        since,
      );
    let since = Date.now();
    a.socket.emit('chat-message', { text: 'x'.repeat(501) });
    await rejected(since);
    await sleep(200);
    expect(b.of('chat-message')).toHaveLength(0);
    await allReadyAndAdvance(clients, 'date');
    since = Date.now();
    a.socket.emit('pick-dates', { dates: [1, 2] });
    await rejected(since);
    emitTogether(clients, 'pick-dates', () => ({ dates: [D3] }));
    await sleep(200);
    await allReadyAndAdvance(clients, 'time');
    since = Date.now();
    // 전에는 이 값이 저장돼 모두 준비할 때 확정 계산이 예외로 멈췄다
    a.socket.emit('pick-times', { times: [1] });
    await rejected(since);
    emitTogether(clients, 'pick-times', () => ({ times: ['12:00–13:00'] }));
    await sleep(200);
    since = Date.now();
    await allReadyAndAdvance(clients, 'location');
    const fin = await a.waitFor<{ finalState: Final }>(
      'final-state-response',
      (p) => !!p?.finalState?.time,
      9000,
      since,
    );
    expect(fin.finalState.time).toBeDefined();
  });

  it('(g9) F62: 확정 날짜가 오늘이면 이미 지난 시각은 거절하고 보낸 사람에게만 알린다', async () => {
    const invitationId = '3';
    await fetch(
      `http://127.0.0.1:${port}/api/invitation/${invitationId}/leave`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({ userId: users[0], dissolve: true }),
      },
    );
    expect(await seedInvitation(port, invitationId, users)).toBe(201);
    await join(invitationId, 'invitation');
    const [a, b] = clients;
    await allReadyAndAdvance(clients, 'date');
    const today = kstDayAfter(0);
    emitTogether(clients, 'pick-dates', () => ({ dates: [today] }));
    await sleep(200);
    await allReadyAndAdvance(clients, 'time');
    let since = Date.now();
    // 00:00 칸은 오늘이면 언제 돌려도 이미 지난 칸이다
    a.socket.emit('pick-times', { times: ['00:00–00:30', '23:30–24:00'] });
    const rej = await a.waitFor<{
      reason: string;
      stage: string;
      message: string;
    }>('action-rejected', (p) => p?.reason === 'past-time', 3000, since);
    expect(rej.stage).toBe('time');
    expect(rej.message).toContain('지난 시각');
    // 보낸 사람에게는 지금 집계를 다시 보내 화면을 맞추게 한다. 저장되지 않았으니 a 의 값은 없다
    const resync = await a.waitFor<{ userId: string; times: string[] }[]>(
      'time-updated',
      () => true,
      3000,
      since,
    );
    expect(JSON.stringify(resync)).not.toContain('00:00–00:30');
    await sleep(200);
    expect(
      b.events.filter(
        (e) =>
          e.at >= since &&
          (e.ev === 'time-updated' || e.ev === 'action-rejected'),
      ),
    ).toHaveLength(0);
    // 내일 날짜였다면 같은 값도 받는다(g4·g6 에서 확인). 오늘 남은 칸만 고르면 받는다
    since = Date.now();
    a.socket.emit('pick-times', { times: ['23:30–24:00'] });
    const nowKst = new Date(Date.now() + 9 * 3600_000);
    const lateNight =
      nowKst.getUTCHours() === 23 && nowKst.getUTCMinutes() >= 30;
    if (lateNight) {
      await a.waitFor(
        'action-rejected',
        (p: { reason?: string }) => p?.reason === 'past-time',
        3000,
        since,
      );
    } else {
      const ok = await b.waitFor<unknown>(
        'time-updated',
        (p) => JSON.stringify(p).includes('23:30–24:00'),
        3000,
        since,
      );
      expect(ok).toBeDefined();
    }
  });
});
