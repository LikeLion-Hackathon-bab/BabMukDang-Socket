/**
 * 리뷰 후속(S7, S3-(4), 재리뷰 R2-5 ~ R2-13) 회귀 시험.
 * 리뷰 지적별로 기대값을 단언한다.
 */
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { Server, Socket } from 'socket.io';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { RoomStoreService } from '../services/room.service';
import { ServerService } from '../services/server.service';
import { RoomHandlers } from '../gateway/room.gateway';
import { LocationService } from 'src/domain/location/services/location.service';
import {
  MemoryRoomSnapshotStore,
  ROOM_SNAPSHOT_STORE,
} from '../persistence/room-snapshot.store';
import { serializeRoom } from '../persistence/room-snapshot.codec';
import { admitToRoom } from 'src/namespace/utils';
import { PresignDto } from 'src/domain/image-upload/dto/presign.dto';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import {
  bootApp,
  connected,
  connectUser,
  FakeSpring,
  QA_ENV,
  type QaClient,
  seedAnnouncement,
  sleep,
} from './harness';

jest.setTimeout(40_000);

const quietLogger = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};

function seedThree(store: RoomStoreService, roomId: string, users: string[]) {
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

/** 정해 둔 상태 코드를 돌려주는 Spring 대역 */
class StatusSpring {
  status = 204;
  delayMs = 0;
  /** 4xx 본문. 기본은 Spring ApiResponse 업무 오류 */
  body: unknown = undefined;
  contentType = 'application/json';
  calls = 0;
  private server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      this.calls++;
      setTimeout(() => {
        res.statusCode = this.status;
        if (this.status >= 400) {
          res.setHeader('content-type', this.contentType);
          const b = this.body ?? {
            code: `HTTP_${this.status}`,
            message: '공고를 찾을 수 없습니다.',
          };
          res.end(typeof b === 'string' ? b : JSON.stringify(b));
        } else res.end();
      }, this.delayMs);
    });
  });
  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/api/v1`;
  }
  async stop() {
    this.server.closeAllConnections?.();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

async function setupSave(status: number, delayMs = 0) {
  const spring = new StatusSpring();
  spring.status = status;
  spring.delayMs = delayMs;
  process.env.SPRING_API_SERVER = await spring.start();
  process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
  const serverService = new ServerService(
    new HttpService(axios.create() as never),
  );
  const store = new RoomStoreService(quietLogger as never, serverService);
  const ROOM = 'announcement:81';
  seedThree(store, ROOM, ['1', '2', '3']);
  store.setStage(ROOM, 'restaurant');
  store.getFinalState(ROOM)!.restaurant = { name: '초밥집' } as never;
  const emitted: Array<{ ev: string; payload: unknown }> = [];
  const server = {
    to: () => ({
      emit: (ev: string, payload: unknown) => emitted.push({ ev, payload }),
    }),
  } as unknown as Server;
  const dissolved: unknown[] = [];
  store
    .getEventEmitter()
    .on('room-dissolved', (e: unknown) => dissolved.push(e));
  new RoomHandlers(
    quietLogger as never,
    store,
    serverService,
  ).handleAutoProgressAnnouncement(server);
  const complete = () =>
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: ROOM, stage: 'restaurant' });
  const failed = () =>
    emitted.filter((e) => e.ev === 'meeting-save-failed').map((e) => e.payload);
  return { spring, store, ROOM, complete, failed, dissolved, emitted };
}

describe('S7 meeting-save-failed 의 이유와 재시도 가능 여부', () => {
  let ctx: Awaited<ReturnType<typeof setupSave>> | undefined;
  afterEach(async () => {
    await ctx?.spring.stop();
    ctx = undefined;
  });

  it('503 → server, retryable. 방과 단계는 그대로', async () => {
    ctx = await setupSave(503);
    ctx.complete();
    await sleep(300);
    expect(ctx.failed()).toEqual([
      { reason: 'server', message: expect.any(String), retryable: true },
    ]);
    expect(ctx.store.getStage(ctx.ROOM)).toBe('restaurant');
    expect(ctx.dissolved).toHaveLength(0);
  });

  it('403(키 틀림) → rejected, retryable=false. 방은 닫지 않는다', async () => {
    ctx = await setupSave(403);
    ctx.complete();
    await sleep(300);
    expect(ctx.failed()).toEqual([
      { reason: 'rejected', message: expect.any(String), retryable: false },
    ]);
    expect(ctx.store.getRoom(ctx.ROOM)).toBeDefined();
  });

  it('404(없는 공고) → meeting-save-failed 대신 방을 닫는다(closed-by-server)', async () => {
    ctx = await setupSave(404);
    ctx.complete();
    await sleep(300);
    expect(ctx.failed()).toHaveLength(0);
    expect(ctx.dissolved).toEqual([
      { roomId: ctx.ROOM, reason: 'closed-by-server' },
    ]);
    expect(ctx.store.getRoom(ctx.ROOM)).toBeUndefined();
  });

  it('FU-2: Spring 의 경로 404(SPRING_API_SERVER 오설정)는 방을 닫지 않고 rejected', async () => {
    ctx = await setupSave(404);
    ctx.spring.body = {
      code: 'HTTP_404',
      message: '요청한 경로를 찾을 수 없습니다.',
    };
    ctx.complete();
    await sleep(300);
    expect(ctx.dissolved).toHaveLength(0);
    expect(ctx.failed()).toEqual([
      { reason: 'rejected', message: expect.any(String), retryable: false },
    ]);
    expect(ctx.store.getRoom(ctx.ROOM)).toBeDefined();
  });

  it('FU-2: 프록시 HTML 404·본문 없는 400·405 는 방을 닫지 않는다', async () => {
    for (const [status, type, body] of [
      [404, 'text/html', '<html>404 Not Found</html>'],
      [400, 'text/plain', ''],
      [405, 'application/json', { code: 'HTTP_405', message: 'x' }],
    ] as const) {
      ctx = await setupSave(status);
      ctx.spring.contentType = type;
      ctx.spring.body = body;
      ctx.complete();
      await sleep(300);
      expect(ctx.dissolved).toHaveLength(0);
      expect(ctx.failed()[0]).toMatchObject({
        reason: 'rejected',
        retryable: false,
      });
      await ctx.spring.stop();
      ctx = undefined;
    }
  });

  it('400(Spring 업무 오류 본문) → 방을 닫는다', async () => {
    ctx = await setupSave(400);
    ctx.complete();
    await sleep(300);
    expect(ctx.dissolved).toHaveLength(1);
    expect(ctx.store.getRoom(ctx.ROOM)).toBeUndefined();
  });

  it('5초 안에 응답이 없으면 timeout, retryable', async () => {
    ctx = await setupSave(204, 6000);
    ctx.complete();
    await sleep(5600);
    expect(ctx.failed()).toEqual([
      { reason: 'timeout', message: expect.any(String), retryable: true },
    ]);
  });

  it('저장 주소가 없으면 rejected, retryable=false (Spring 호출 없음)', async () => {
    ctx = await setupSave(204);
    delete process.env.SPRING_API_SERVER;
    ctx.complete();
    await sleep(100);
    expect(ctx.failed()).toEqual([
      { reason: 'rejected', message: expect.any(String), retryable: false },
    ]);
    expect(ctx.spring.calls).toBe(0);
  });

  it('식당 이름이 비어 있으면 incomplete, retryable', async () => {
    ctx = await setupSave(204);
    ctx.store.getFinalState(ctx.ROOM)!.restaurant = { name: '   ' } as never;
    ctx.complete();
    await sleep(100);
    expect(ctx.failed()).toEqual([
      { reason: 'incomplete', message: expect.any(String), retryable: true },
    ]);
  });

  it('V1-4: 확정 식당이 없으면 저장하지 않고 식당 단계에서 다시 고르게 한다', async () => {
    ctx = await setupSave(204);
    ctx.store.getFinalState(ctx.ROOM)!.restaurant = undefined;
    ctx.complete();
    await sleep(100);
    expect(ctx.failed()).toEqual([]);
    expect(ctx.spring.calls).toBe(0);
    expect(ctx.store.getStage(ctx.ROOM)).toBe('restaurant');
    expect(
      ctx.emitted.filter((e) => e.ev === 'stage-changed').map((e) => e.payload),
    ).toEqual([
      expect.objectContaining({ stage: 'restaurant', reason: 'no-votes' }),
    ]);
  });
});

describe('409 채택값 (R2-9, R2-13)', () => {
  let spring: FakeSpring;
  afterEach(async () => spring?.stop());

  async function setup(ns: 'announcement' | 'invitation') {
    spring = new FakeSpring();
    process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
    process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
    const serverService = new ServerService(
      new HttpService(axios.create() as never),
    );
    const store = new RoomStoreService(quietLogger as never, serverService);
    const server = {
      to: () => ({ emit: () => {} }),
    } as unknown as Server;
    const h = new RoomHandlers(quietLogger as never, store, serverService);
    if (ns === 'announcement') h.handleAutoProgressAnnouncement(server);
    else h.handleAutoProgressInvitation(server);
    return store;
  }

  it('R2-9: 후보에 없는 저장 식당은 좌표를 넣지 않는다(lat:0,lng:0 아님)', async () => {
    const store = await setup('announcement');
    const ROOM = 'announcement:82';
    seedThree(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'restaurant');
    store.getFinalState(ROOM)!.restaurant = {
      id: 'r1',
      name: '내가 고른 집',
      lat: 37.5,
      lng: 127,
    };
    spring.stored.set('82', '먼저 저장된 집');
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: ROOM, stage: 'restaurant' });
    await sleep(300);
    const r = store.getFinalState(ROOM)!.restaurant as unknown as Record<
      string,
      unknown
    >;
    expect(r.name).toBe('먼저 저장된 집');
    expect(r.place_name).toBe('먼저 저장된 집');
    expect(r).not.toHaveProperty('lat');
    expect(r).not.toHaveProperty('lng');
  });

  it('R2-13: 같은 이름 후보가 여럿이면 표를 가장 많이 받은 후보를 채택', async () => {
    const store = await setup('announcement');
    const ROOM = 'announcement:83';
    seedThree(store, ROOM, ['1', '2', '3']);
    store.setStage(ROOM, 'restaurant');
    const room = store.getRoom(ROOM)!;
    room.restaurant = {
      initialRestaurants: [
        { id: 'a', name: '김밥천국', lat: 1, lng: 1 },
        { id: 'b', name: '김밥천국', lat: 2, lng: 2 },
        { id: 'c', name: '초밥집', lat: 3, lng: 3 },
      ],
      restaurantUserList: new Map([
        ['1', 'b'],
        ['2', 'b'],
        ['3', 'a'],
      ]),
    };
    store.getFinalState(ROOM)!.restaurant =
      room.restaurant.initialRestaurants[2];
    spring.stored.set('83', '김밥천국');
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: ROOM, stage: 'restaurant' });
    await sleep(300);
    expect(store.getFinalState(ROOM)!.restaurant!.id).toBe('b');
  });

  it('R2-13: 초대 409 는 장소 후보를 통째로, 날짜는 방 형식, 시간은 고른 범위로 맞춘다', async () => {
    const store = await setup('invitation');
    const INV = 'invitation:3';
    store.seedFromInvitation(INV, {
      invitationId: '3',
      participants: [
        { userId: '1', username: 'a', userProfileImageURL: '' },
        { userId: '2', username: 'b', userProfileImageURL: '' },
      ],
      recentMenu: [],
    } as never);
    store.setStage(INV, 'restaurant');
    const room = store.getRoom(INV)!;
    const yeoksam = {
      id: 'y',
      placeName: '역삼역',
      lat: 37.5,
      lng: 127.03,
      address: '서울 강남구 역삼동',
    };
    room.location = {
      candidates: new Map([
        [
          'g',
          {
            id: 'g',
            placeName: '강남역',
            lat: 1,
            lng: 1,
            address: '서울 강남구',
          },
        ],
        ['y', yeoksam],
      ]),
      votes: new Map(),
      maxCandidates: 5,
    };
    room.time = {
      pickedByUser: new Map([
        ['1', ['13:00–15:00', '14:00–16:00']],
        ['2', ['14:00–16:00']],
      ]),
    };
    Object.assign(store.getFinalState(INV)!, {
      date: '2026-12-01',
      time: '13:00–15:00',
      location: room.location.candidates.get('g'),
      restaurant: { name: '초밥집', place_name: '초밥집' },
    });
    spring.invitationStored.set('3', {
      meetingAt: '2026-12-02T05:00:00Z', // KST 12월 2일 14:00
      location: '역삼역',
      restaurant: '초밥집',
    });
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(400);
    const f = store.getFinalState(INV)!;
    expect(store.getStage(INV)).toBe('finish');
    expect(f.location).toEqual(yeoksam);
    expect(f.date).toBe('2026-12-02');
    expect(f.time).toBe('14:00–16:00');
  });
});

describe('방 저장소 (R2-5, R2-11, R2-12, S3-(4), R2-6)', () => {
  const serverService = new ServerService(
    new HttpService(axios.create() as never),
  );

  it('R2-5: 나간 직후 늦게 온 권위 시드는 나간 사람을 다시 넣지 않는다. 창이 지나면 넣는다', async () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    store.departedWindowMs = 200;
    const ROOM = 'announcement:90';
    seedThree(store, ROOM, ['1', '2', '3']);
    expect(store.leaveRoom(ROOM, '3', false)).toBe('left');
    // 입장 API 가 나가기 전에 읽은 옛 명단
    store.seedFromAnnouncement(
      ROOM,
      {
        announcementId: '90',
        location: '',
        meetingAt: '',
        participants: ['1', '2', '3'].map((u) => ({
          userId: u,
          userName: u,
        })) as never,
        recentMenu: [] as never,
      },
      true,
    );
    expect(Array.from(store.getParticipants(ROOM).keys())).toEqual(['1', '2']);
    expect(store.canJoin(ROOM, '3')).toBe(false);
    await sleep(250);
    seedThree(store, ROOM, ['1', '2', '3']);
    expect(store.canJoin(ROOM, '3')).toBe(true);
  });

  it('R2-5: departed 는 스냅샷에 들어가 재시작 뒤에도 유지된다', async () => {
    const snap = new MemoryRoomSnapshotStore();
    const a = new RoomStoreService(quietLogger as never, serverService, snap);
    a.isInvitation = false;
    const ROOM = 'announcement:91';
    seedThree(a, ROOM, ['1', '2', '3']);
    a.leaveRoom(ROOM, '3', false);
    await a.onModuleDestroy();
    const b = new RoomStoreService(quietLogger as never, serverService, snap);
    b.isInvitation = false;
    await b.onApplicationBootstrap();
    seedThree(b, ROOM, ['1', '2', '3']);
    expect(b.canJoin(ROOM, '3')).toBe(false);
  });

  it('R2-12: 이미 준비한 사람이 다시 준비를 보내도 카운트다운을 다시 시작하지 않는다', () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    const ROOM = 'announcement:92';
    seedThree(store, ROOM, ['1', '2']);
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    const t = store.getRoom(ROOM)!.timeout;
    expect(t).toBeDefined();
    expect(store.updateParticipantReadyState(ROOM, '2', true)).toBe(true);
    expect(store.getRoom(ROOM)!.timeout).toBe(t);
    clearTimeout(t);
  });

  it('R2-11: 종료 중 저장 실패는 재시도 타이머를 만들지 않는다', async () => {
    const snap = new MemoryRoomSnapshotStore();
    const store = new RoomStoreService(
      quietLogger as never,
      serverService,
      snap,
    );
    store.isInvitation = false;
    const ROOM = 'announcement:93';
    seedThree(store, ROOM, ['1']);
    snap.failSaves = 5;
    await store.onModuleDestroy();
    expect((store as unknown as { retryTimer?: unknown }).retryTimer).toBe(
      undefined,
    );
  });

  it('S3-(4): 기동 복원이 실패하면 시드·나가기 전에 그 방 키를 읽고, 뒤에서 전체 복원을 다시 한다', async () => {
    const snap = new MemoryRoomSnapshotStore();
    const a = new RoomStoreService(quietLogger as never, serverService, snap);
    a.isInvitation = false;
    seedThree(a, 'announcement:94', ['1', '2', '3']);
    seedThree(a, 'announcement:95', ['4', '5']);
    a.setStage('announcement:94', 'menu');
    await a.onModuleDestroy();

    const b = new RoomStoreService(quietLogger as never, serverService, snap);
    b.isInvitation = false;
    b.restoreRetryMs = 150;
    snap.failLoads = 1;
    await b.onApplicationBootstrap();
    expect(b.isRestoreUncertain()).toBe(true);
    expect(b.getRoom('announcement:94')).toBeUndefined();
    // 나가기 알림이 이 틈에 와도 복원된 방에 적용된다(전에는 noop → 다음 재시작에 3이 되살아남)
    await b.ensureRestored('announcement:94');
    expect(b.getStage('announcement:94')).toBe('menu');
    expect(b.leaveRoom('announcement:94', '3', false)).toBe('left');
    await sleep(300);
    expect(b.isRestoreUncertain()).toBe(false);
    expect(b.canJoin('announcement:95', '5')).toBe(true);
    // 진행 중인 방은 전체 복원이 덮어쓰지 않는다
    expect(b.canJoin('announcement:94', '3')).toBe(false);
    await b.onModuleDestroy();
  });

  it('R2-6: finish 스냅샷은 버리지만 끝난 방으로 기억한다', async () => {
    const snap = new MemoryRoomSnapshotStore();
    const a = new RoomStoreService(quietLogger as never, serverService, snap);
    a.isInvitation = false;
    const ROOM = 'announcement:96';
    seedThree(a, ROOM, ['1', '2']);
    a.setStage(ROOM, 'finish');
    snap.data.set(ROOM, serializeRoom(a.getRoom(ROOM)!));
    const b = new RoomStoreService(quietLogger as never, serverService, snap);
    b.isInvitation = false;
    await b.onApplicationBootstrap();
    expect(b.getRoom(ROOM)).toBeUndefined();
    expect(b.isFinished(ROOM, '1')).toBe(true);
    // 끝날 때의 참여자가 아니면 알 수 없다(FU-12)
    expect(b.isFinished(ROOM, '9')).toBe(false);
    // 같은 id 로 새 방이 생기면 끝난 방 표시는 지운다
    seedThree(b, ROOM, ['1', '2']);
    expect(b.isFinished(ROOM, '1')).toBe(false);
  });

  it('R2-6: 끝난 방에 연결하면 Room finished 와 reason 을 준다', async () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    store.markFinished('announcement:97', ['1']);
    const socket = { data: {}, join: jest.fn() } as unknown as Socket;
    const next = jest.fn();
    await admitToRoom(store, socket, 'announcement:97', '1', next);
    const err = next.mock.calls[0][0] as Error & { data?: unknown };
    expect(err.message).toBe('Room finished');
    expect(err.data).toEqual({ reason: 'room-finished', roomId: '97' });
    await admitToRoom(store, socket, 'announcement:98', '1', next);
    expect((next.mock.calls[1][0] as Error).message).toBe(
      'Forbidden: not a room member',
    );
    // 비참여자는 끝난 방인지 알 수 없다(FU-12)
    await admitToRoom(store, socket, 'announcement:97', '9', next);
    expect((next.mock.calls[2][0] as Error).message).toBe(
      'Forbidden: not a room member',
    );
  });
});

describe('게이트웨이 응답 범위 (R2-7, R2-8)', () => {
  const serverService = new ServerService(
    new HttpService(axios.create() as never),
  );

  function fakeServer() {
    const sent: Array<{ to: string; ev: string; payload: unknown }> = [];
    const server = {
      to: (to: string) => ({
        emit: (ev: string, payload: unknown) => sent.push({ to, ev, payload }),
      }),
    } as unknown as Server;
    return { server, sent };
  }
  function fakeClient(id: string) {
    const sent: Array<{ ev: string; payload: unknown }> = [];
    const client = {
      id,
      emit: (ev: string, payload: unknown) => sent.push({ ev, payload }),
    } as unknown as Socket;
    return { client, sent };
  }

  it('R2-7: 저장 대기 중 재접속하면 준비 해제가 거부되므로 방 전체에 방송하지 않는다', () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    const ROOM = 'announcement:100';
    seedThree(store, ROOM, ['1', '2', '3']);
    ['1', '2', '3'].forEach((u) =>
      store.updateParticipantReadyState(ROOM, u, true),
    );
    clearTimeout(store.getRoom(ROOM)!.timeout);
    store.getRoom(ROOM)!.timeout = undefined;
    store.beginTransition(ROOM);
    const h = new RoomHandlers(quietLogger as never, store, serverService);
    const { server, sent } = fakeServer();
    const c = fakeClient('s1');
    h.syncReadyOnReconnect(server, c.client, ROOM, '1');
    expect(sent).toHaveLength(0);
    expect(c.sent).toEqual([
      {
        ev: 'ready-state-changed',
        payload: { readyCount: 3, participantCount: 3 },
      },
    ]);
    store.endTransition(ROOM);
  });

  it('R2-8: 잠금 거부는 보낸 사람에게만 action-rejected 와 현재 단계 상태를 보낸다', () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    new LocationService(store);
    const ROOM = 'announcement:101';
    seedThree(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'location-vote');
    store.beginTransition(ROOM);
    const h = new RoomHandlers(quietLogger as never, store, serverService);
    const { server, sent } = fakeServer();
    h.handleInitialStateResponse(server);
    const c = fakeClient('sock-1');
    expect(h.rejectIfLocked(c.client, ROOM, 'vote-location')).toBe(true);
    expect(c.sent[0]).toEqual({
      ev: 'action-rejected',
      payload: {
        reason: 'locked',
        stage: 'location-vote',
        message: expect.any(String),
      },
    });
    // 방 전체(roomId)가 아니라 그 소켓에만 간다
    expect(sent.map((s) => [s.to, s.ev])).toEqual([
      ['sock-1', 'initial-state-response'],
    ]);
    store.endTransition(ROOM);
    expect(h.rejectIfLocked(c.client, ROOM, 'vote-location')).toBe(false);
  });

  it('지나간 단계의 표는 잠금이 아니어도 거절하고 보낸 사람에게만 알린다', () => {
    const store = new RoomStoreService(quietLogger as never, serverService);
    new LocationService(store);
    const ROOM = 'announcement:102';
    seedThree(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'exclude-menu');
    const h = new RoomHandlers(quietLogger as never, store, serverService);
    const { server, sent } = fakeServer();
    h.handleInitialStateResponse(server);
    const c = fakeClient('sock-1');
    expect(h.rejectIfLocked(c.client, ROOM, 'vote-location')).toBe(true);
    expect(h.rejectIfLocked(c.client, ROOM, 'add-location-candidate')).toBe(
      true,
    );
    expect(c.sent[0]).toEqual({
      ev: 'action-rejected',
      payload: {
        reason: 'stale-stage',
        stage: 'exclude-menu',
        message: expect.any(String),
      },
    });
    expect(sent.every((s) => s.to === 'sock-1')).toBe(true);
    // 지금 단계의 이벤트는 그대로 받는다
    expect(h.rejectIfLocked(c.client, ROOM, 'exclude-menu')).toBe(false);
    // 끝난 방에서도 같다
    store.setStage(ROOM, 'finish');
    expect(h.rejectIfLocked(c.client, ROOM, 'pick-restaurant')).toBe(true);
  });
});

describe('R2-10 presign 본문 userId', () => {
  it.each([['12'], [12], [undefined]])('userId=%p 는 통과', async (userId) => {
    const dto = plainToInstance(PresignDto, {
      userId,
      contentType: 'image/png',
      size: 10,
    });
    expect(await validate(dto, { forbidNonWhitelisted: true })).toEqual([]);
  });
  it('객체 userId 는 거부', async () => {
    const dto = plainToInstance(PresignDto, {
      userId: { a: 1 },
      contentType: 'image/png',
      size: 10,
    });
    expect((await validate(dto)).length).toBeGreaterThan(0);
  });
});

describe('재접속 응답 모양 (q3 §4), 끝난 방 연결 (R2-6) — 실제 앱', () => {
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('공고방 재접속의 final-state-response 는 {roomId, finalState}, 끝난 방 연결은 Room finished', async () => {
    const booted = await bootApp(0, (b) =>
      b
        .overrideProvider(ROOM_SNAPSHOT_STORE)
        .useValue(new MemoryRoomSnapshotStore()),
    );
    app = booted.app;
    const id = `${Date.now() % 100000}3`;
    expect(await seedAnnouncement(booted.port, id, ['11', '12'])).toBe(201);
    const a = connectUser(booted.port, '11', id);
    clients.push(a);
    await connected(a);
    const fs = await a.waitFor<{ roomId?: string; finalState?: unknown }>(
      'final-state-response',
    );
    expect(fs.roomId).toBe(`announcement:${id}`);
    expect(fs.finalState).toEqual({ date: '', time: '' });

    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    store.markFinished(`announcement:${id}`);
    store.deleteRoom(`announcement:${id}`);
    const b = connectUser(booted.port, '12', id);
    clients.push(b);
    const err = await new Promise<Error & { data?: unknown }>((resolve) =>
      b.socket.once('connect_error', resolve),
    );
    expect(err.message).toBe('Room finished');
    expect(err.data).toEqual({ reason: 'room-finished', roomId: id });
  });
});
