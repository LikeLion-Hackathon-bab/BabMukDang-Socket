/**
 * 게이트웨이 E2E 시험 공용 준비물. 시험은 두 파일로 나눴다(공고 방·초대 방).
 * 한 파일에 모두 있으면 단계마다 카운트다운(READY_COUNTDOWN_MS)을 기다려 이 파일 하나가 90초 넘게 걸렸고,
 * Jest 작업자 하나가 끝까지 붙잡혀 전체 시험 시간이 이 파일 길이로 정해졌다. 나누면 두 작업자가 동시에 돈다.
 * 파일마다 자기 Nest 앱·가짜 서버를 띄우고 Redis 는 쓰지 않아(메모리 저장) 서로 겹치지 않는다.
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
  sleep,
} from './harness';

export type StageChanged = {
  stage: string;
  reason?: string;
  message?: string;
};
export type Cand = {
  id: string;
  label: string;
  ref: { lat: number; lng: number };
};
export type Menu = { code: string; label: string };
export type Restaurant = { id: string; name: string; place_name?: string };
export type FinalRestaurant = { id: string; label: string; ref?: unknown };
export type Final = {
  location?: Cand;
  menu?: Menu;
  restaurant?: FinalRestaurant;
  date?: string;
  time?: string;
};
export type Initial<T> = { roomId?: string; stage?: string; initialState?: T };

/** 메뉴 추천 AI(/v1/recommend) 와 카카오 로컬(/v2/local/search/keyword) 대역 */
export class FakeUpstreams {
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

export let seq = 0;
// 시간 고르기는 오늘 지난 시각을 막는다(F62). 날짜를 고정하면 그날이 지난 뒤 시험이 깨지므로
// 한국 날짜 기준 며칠 뒤로 잡는다. D2 < D3 < D4 < D5.
export const kstDayAfter = (days: number) =>
  new Date(Date.now() + 9 * 3600_000 + days * 86400_000)
    .toISOString()
    .slice(0, 10);
export const [D2, D3, D4, D5] = [3, 4, 5, 6].map(kstDayAfter);
export const newRoomId = () => `${(Date.now() % 100000) * 10 + (seq++ % 10)}`;

/** 같은 순간(같은 이벤트 루프 차례)에 3명이 보낸다 */
export function emitTogether(
  clients: QaClient[],
  ev: string,
  payloadOf: (c: QaClient, i: number) => unknown,
) {
  clients.forEach((c, i) => c.socket.emit(ev, payloadOf(c, i)));
}

export async function allReadyExpectRetry(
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

export function waitInitial<T>(c: QaClient, stage: string, since: number) {
  return c.waitFor<Initial<T>>(
    'initial-state-response',
    (p) => p?.stage === stage && !!p.initialState,
    9000,
    since,
  );
}

export async function seedInvitation(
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
export async function addPlacesAndGoVote(clients: QaClient[]): Promise<Cand[]> {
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

export type GatewayRoom = {
  users: string[];
  port: number;
  clients: QaClient[];
  spring: FakeSpring;
  upstreams: FakeUpstreams;
  join: (roomId: string, ns?: string) => Promise<void>;
};

/** describe 안에서 부른다. 앱·가짜 서버를 띄우고 시험마다 접속을 닫는다 */
export function useGatewayRoom(): GatewayRoom {
  let app: INestApplication | undefined;
  const room = {
    users: ['21', '22', '23'],
    port: 0,
    clients: [] as QaClient[],
  } as GatewayRoom;
  room.join = async (roomId: string, ns = 'announcement') => {
    room.clients = room.users.map((u) => connectUser(room.port, u, roomId, ns));
    await Promise.all(room.clients.map((c) => connected(c)));
    await Promise.all(
      room.clients.map((c) =>
        c.waitFor<{ stage: string }>(
          'stage-changed',
          (p) => p.stage === 'waiting',
        ),
      ),
    );
  };

  beforeAll(async () => {
    room.spring = new FakeSpring();
    room.upstreams = new FakeUpstreams();
    process.env.SPRING_API_SERVER = (await room.spring.start()) + '/api/v1';
    const up = await room.upstreams.start();
    process.env.FOOD_RECOMMEND_SERVER = up;
    process.env.KAKAO_LOCAL_BASE_URL = up;
    process.env.KAKAO_REST_KEY = 'qa-kakao';
    delete process.env.REDIS_URL;
    const booted = await bootApp(0);
    app = booted.app;
    room.port = booted.port;
  });

  afterEach(() => {
    room.clients.forEach((c) => c.close());
    room.clients = [];
    room.upstreams.kakaoFail = false;
  });

  afterAll(async () => {
    if (app) await app.close();
    await room.spring.stop();
    await room.upstreams.stop();
  });

  return room;
}
