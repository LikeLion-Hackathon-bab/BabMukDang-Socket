/**
 * 후속 PR 리뷰(qa-cloud/review/socket/REPORT.md "후속 PR 리뷰") FU-1, FU-3~FU-9, FU-11, FU-16
 * 와 검증 16 R-2(동점이면 확정값을 보내지 않음) 회귀 시험.
 */
import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server, Socket } from 'socket.io';
import { RoomStoreService } from '../services/room.service';
import { ServerService } from '../services/server.service';
import { RoomHandlers } from '../gateway/room.gateway';
import { MenuService } from 'src/domain/menu/services/menu.service';
import { LocationService } from 'src/domain/location/services/location.service';
import { LocationHandlers } from 'src/domain/location/gateway/location.gateway';
import {
  MemoryRoomSnapshotStore,
  RedisRoomSnapshotStore,
} from '../persistence/room-snapshot.store';
import { admitToRoom } from 'src/namespace/utils';
import { FakeSpring, QA_ENV, sleep } from './harness';

jest.setTimeout(30_000);

const quiet = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
const serverService = new ServerService(new HttpService(axios.create()));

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

function fakeServer() {
  const sent: Array<{ to: string; ev: string; payload: unknown }> = [];
  const server = {
    to: (to: string) => ({
      emit: (ev: string, payload: unknown) => sent.push({ to, ev, payload }),
    }),
  } as unknown as Server;
  return { server, sent };
}

describe('FU-1 메뉴 초기화 중 재접속', () => {
  it('두 번째 초기화가 메뉴판을 덮지 않고, 추천은 한 번만 부른다', async () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const menu = new MenuService(store);
    const ROOM = 'announcement:200';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'menu');
    let calls = 0;
    const boards = [
      [{ code: '01', label: '김치찌개' }],
      [{ code: '02', label: '물냉면' }],
    ];
    jest
      .spyOn(
        menu as unknown as { getMenuRecommendation: () => Promise<unknown> },
        'getMenuRecommendation',
      )
      .mockImplementation(async () => {
        const board = boards[calls++];
        await sleep(150);
        return board;
      });
    const h = new RoomHandlers(quiet as never, store, serverService);
    const { server, sent } = fakeServer();
    h.handleInitialStateResponse(server);
    // 단계 진입(방 전체) 직후 재접속(그 소켓만)
    store.getStageState(ROOM);
    store.getStageState(ROOM, 'sock-2');
    await sleep(400);
    expect(calls).toBe(1);
    const boardsSent = sent
      .filter((s) => s.ev === 'initial-state-response')
      .map((s) => [
        s.to,
        (
          s.payload as {
            initialState: { availableMenus: Array<{ label: string }> };
          }
        ).initialState.availableMenus[0]?.label,
      ]);
    expect(boardsSent).toEqual([
      [ROOM, '김치찌개'],
      ['sock-2', '김치찌개'],
    ]);
    expect(store.getRoom(ROOM)!.menu!.availableMenus[0].label).toBe('김치찌개');
  });
});

describe('FU-3 Redis 가 응답을 멈추면', () => {
  let srv: net.Server;
  const sockets: net.Socket[] = [];
  afterEach(async () => {
    sockets.forEach((s) => s.destroy());
    await new Promise<void>((r) => srv.close(() => r()));
  });
  it('get() 은 loadTimeoutMs 안에 undefined 로 끝난다', async () => {
    // 연결은 받지만 아무 응답도 하지 않는 서버
    srv = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address() as AddressInfo;
    const r = new RedisRoomSnapshotStore({
      url: `redis://127.0.0.1:${port}`,
      keyPrefix: 'qa:',
      ttlSeconds: 60,
      loadTimeoutMs: 300,
    });
    const t0 = Date.now();
    await expect(r.get('announcement:1')).resolves.toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1500);
    await r.onModuleDestroy();
  });
});

describe('복원 불확실 중 키도 못 읽을 때 (FU-4, FU-5, FU-6, FU-7)', () => {
  async function restarted() {
    const snap = new MemoryRoomSnapshotStore();
    const a = new RoomStoreService(quiet as never, serverService, snap);
    a.isInvitation = false;
    seed(a, 'announcement:300', ['1', '2', '3']);
    a.setStage('announcement:300', 'menu');
    seed(a, 'announcement:301', ['4', '5']);
    await a.onModuleDestroy();
    const b = new RoomStoreService(quiet as never, serverService, snap);
    b.isInvitation = false;
    b.restoreRetryMs = 100;
    snap.failLoads = 1;
    await b.onApplicationBootstrap();
    return { b, snap };
  }

  it('FU-4: ensureRestored 는 unavailable 을 돌려주고 새 방을 만들지 않는다', async () => {
    const { b, snap } = await restarted();
    snap.failLoads = 1; // 단건 GET 도 실패
    expect(await b.ensureRestored('announcement:300')).toBe('unavailable');
    expect(b.getRoom('announcement:300')).toBeUndefined();
    await sleep(250); // 전체 복원 재시도 성공
    expect(b.getStage('announcement:300')).toBe('menu');
    await b.onModuleDestroy();
  });

  it('FU-6: 키를 못 읽은 나가기는 미뤄 두었다가 복원할 때 적용한다', async () => {
    const { b, snap } = await restarted();
    snap.failLoads = 1;
    expect(await b.leaveRoomRestoring('announcement:300', '3', false)).toBe(
      'deferred',
    );
    await sleep(250);
    expect(b.canJoin('announcement:300', '3')).toBe(false);
    expect(b.canJoin('announcement:300', '1')).toBe(true);
    await b.onModuleDestroy();
  });

  it('FU-5: 복원 불확실 중 해산한 방은 늦은 전체 복원이 되살리지 않는다', async () => {
    const { b, snap } = await restarted();
    snap.failLoads = 1;
    snap.failRemoves = 1; // 키 삭제도 실패해 Redis 에 남는다
    expect(await b.leaveRoomRestoring('announcement:301', '4', true)).toBe(
      'dissolved',
    );
    await sleep(250);
    expect(b.getRoom('announcement:301')).toBeUndefined();
    expect(b.getStage('announcement:300')).toBe('menu');
    await b.onModuleDestroy();
  });

  it('FU-7: 연결 확인이 일시적으로 실패하면 Forbidden 이 아니라 restore-pending', async () => {
    const { b, snap } = await restarted();
    snap.failLoads = 1;
    const next = jest.fn();
    const socket = { data: {}, join: jest.fn() } as unknown as Socket;
    await admitToRoom(b, socket, 'announcement:300', '1', next);
    const err = next.mock.calls[0][0] as Error & { data?: unknown };
    expect(err.message).toBe('Room check failed');
    expect(err.data).toEqual({ reason: 'restore-pending', retryable: true });
    await b.onModuleDestroy();
  });
});

describe('FU-8 장소 이름 검사', () => {
  it('공백뿐이거나 255자 넘는 후보는 받지 않고, 앞뒤 공백은 지운다', () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const svc = new LocationService(store);
    const ROOM = 'announcement:400';
    seed(store, ROOM, ['1']);
    store.setStage(ROOM, 'location');
    const h = new LocationHandlers(quiet as never, svc as never);
    const { server, sent } = fakeServer();
    h.server = server;
    const out: Array<{ ev: string; payload: unknown }> = [];
    const client = {
      id: 's',
      emit: (ev: string, payload: unknown) => out.push({ ev, payload }),
    } as unknown as Socket;
    const add = (placeName: string) =>
      h.handleAddLocationCandidate(
        client,
        { placeName, lat: 37, lng: 127, address: 'a' } as never,
        ROOM,
        { userId: '1', username: '1' } as never,
      );
    add('   ');
    add('가'.repeat(256));
    expect(out.map((o) => (o.payload as { reason: string }).reason)).toEqual([
      'invalid',
      'invalid',
    ]);
    expect(sent).toHaveLength(0);
    add('  강남역  ');
    expect(svc.getCandidates(ROOM).map((c) => c.placeName)).toEqual(['강남역']);
  });
});

describe('완료 저장 앞뒤 (FU-8 persist, FU-9, FU-16, R-2)', () => {
  let spring: FakeSpring;
  afterEach(async () => spring?.stop());
  async function ctx(ns: 'announcement' | 'invitation') {
    spring = new FakeSpring();
    process.env.SPRING_API_SERVER = (await spring.start()) + '/api/v1';
    process.env.ROOM_RESULT_KEY = QA_ENV.ROOM_RESULT_KEY;
    const store = new RoomStoreService(quiet as never, serverService);
    new LocationService(store);
    const { server, sent } = fakeServer();
    const h = new RoomHandlers(quiet as never, store, serverService);
    if (ns === 'announcement') h.handleAutoProgressAnnouncement(server);
    else h.handleAutoProgressInvitation(server);
    h.handleFinalStateResponse(server);
    return { store, sent };
  }

  it('FU-8: 공백 식당 이름은 Spring 에 보내지 않고 incomplete', async () => {
    const { store, sent } = await ctx('announcement');
    const ROOM = 'announcement:500';
    seed(store, ROOM, ['1']);
    store.setStage(ROOM, 'restaurant');
    store.getFinalState(ROOM)!.restaurant = { name: '   ' } as never;
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: ROOM, stage: 'restaurant' });
    await sleep(200);
    expect(spring.calls).toHaveLength(0);
    expect(
      sent.find((s) => s.ev === 'meeting-save-failed')?.payload,
    ).toMatchObject({ reason: 'incomplete' });
    expect(store.getRoom(ROOM)).toBeDefined();
  });

  it('FU-9: 초대 409 에서 날짜만 다르면 합의된 시간 범위를 유지한다', async () => {
    const { store } = await ctx('invitation');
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
    store.getRoom(INV)!.time = {
      pickedByUser: new Map([
        ['1', ['13:00–16:00']],
        ['2', ['13:00–14:00']],
      ]),
    };
    Object.assign(store.getFinalState(INV)!, {
      date: '2026-12-01',
      time: '13:00–14:00',
      location: { id: 'g', placeName: '강남역', lat: 1, lng: 1, address: 'x' },
      restaurant: { name: '초밥집', place_name: '초밥집' },
    });
    spring.invitationStored.set('3', {
      meetingAt: '2026-12-02T13:00:00+09:00',
      location: '강남역',
      restaurant: '초밥집',
    });
    store
      .getEventEmitter()
      .emit('ready-state-completed', { roomId: INV, stage: 'restaurant' });
    await sleep(300);
    const f = store.getFinalState(INV)!;
    expect([f.date, f.time]).toEqual(['2026-12-02', '13:00–14:00']);
  });

  it('R-2·FU-16: 동점이면 확정값(final-state-response)을 보내지 않고, 그 단계 확정값을 비운다', async () => {
    const { store, sent } = await ctx('announcement');
    const ROOM = 'announcement:600';
    seed(store, ROOM, ['1', '2']);
    store.setStage(ROOM, 'location-vote');
    const room = store.getRoom(ROOM)!;
    room.location = {
      candidates: new Map([
        ['a', { id: 'a', placeName: 'A', lat: 1, lng: 1, address: 'A' }],
        ['b', { id: 'b', placeName: 'B', lat: 2, lng: 2, address: 'B' }],
      ]),
      votes: new Map([
        ['a', new Set(['1'])],
        ['b', new Set(['2'])],
      ]),
      maxCandidates: 5,
    };
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(3400);
    expect(sent.filter((s) => s.ev === 'final-state-response')).toHaveLength(0);
    const sc = sent.find((s) => s.ev === 'stage-changed')?.payload as {
      stage: string;
      reason?: string;
    };
    expect(sc).toMatchObject({ stage: 'location-vote', reason: 'tie' });
    expect(store.getFinalState(ROOM)!.location).toBeUndefined();

    // 동점이 풀리면 확정값을 보낸다
    room.location.votes.get('a')!.add('2');
    room.location.votes.get('b')!.delete('2');
    store.updateParticipantReadyState(ROOM, '1', true);
    store.updateParticipantReadyState(ROOM, '2', true);
    await sleep(100);
    const fs = sent.find((s) => s.ev === 'final-state-response')?.payload as {
      finalState: { location?: { id: string } };
    };
    expect(fs.finalState.location?.id).toBe('a');
    clearTimeout(store.getRoom(ROOM)!.timeout);
  });
});

describe('FU-11 나가기가 시드보다 먼저 오면', () => {
  it('그 사람을 넣는 늦은 시드가 다시 넣지 않는다', () => {
    const store = new RoomStoreService(quiet as never, serverService);
    const ROOM = 'announcement:700';
    seed(store, ROOM, ['1', '2']);
    expect(store.leaveRoom(ROOM, '3', false)).toBe('noop');
    seed(store, ROOM, ['1', '2', '3']);
    expect(store.canJoin(ROOM, '3')).toBe(false);
  });
});
