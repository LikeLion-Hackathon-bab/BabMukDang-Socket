import type { INestApplication } from '@nestjs/common';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import {
  ROOM_SNAPSHOT_STORE,
  MemoryRoomSnapshotStore,
} from 'src/domain/room/persistence/room-snapshot.store';
import {
  bootApp,
  connectUser,
  connected,
  seedAnnouncement,
  sleep,
  type QaClient,
} from './harness';

/**
 * 아무도 안 보는 방 정리 (#56).
 * finish 에서 모두 탭을 닫으면 방이 메모리에 계속 남았다(cleanupInactiveRooms 를 부르는 곳이 없었다).
 */
const quiet = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
const MIN = 60_000;

function seeded(stage: 'finish' | 'menu') {
  const store = new RoomStoreService(quiet as never, {} as never);
  const R = 'announcement:1';
  store.seedFromAnnouncement(R, {
    announcementId: '1',
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: ['1', '2'].map((u) => ({ userId: u, userName: u })) as never,
    recentMenu: [] as never,
  });
  store.setStage(R, stage);
  return { store, R, t0: store.getRoom(R)!.updatedAt };
}

describe('cleanupInactiveRooms', () => {
  it('finish 방은 아무도 없이 10분 지나면 끝난 방으로 기록하고 지운다', () => {
    const { store, R, t0 } = seeded('finish');
    expect(store.cleanupInactiveRooms(t0 + 9 * MIN)).toBe(0);
    expect(store.getRoom(R)).toBeDefined();
    expect(store.cleanupInactiveRooms(t0 + 11 * MIN)).toBe(1);
    expect(store.getRoom(R)).toBeUndefined();
    // 늦게 다시 들어온 참여자는 room-finished 를 받는다
    expect(store.isFinished(R, '1')).toBe(true);
  });

  it('연결된 소켓이 있으면 지우지 않고, 마지막 소켓이 끊긴 때부터 다시 센다', () => {
    const { store, R, t0 } = seeded('finish');
    store.noteConnected(R);
    store.noteConnected(R);
    expect(store.cleanupInactiveRooms(t0 + 60 * MIN)).toBe(0);
    store.noteDisconnected(R);
    expect(store.cleanupInactiveRooms(t0 + 60 * MIN)).toBe(0);
    store.noteDisconnected(R);
    const left = Date.now();
    expect(store.cleanupInactiveRooms(left + 9 * MIN)).toBe(0);
    expect(store.cleanupInactiveRooms(left + 11 * MIN)).toBe(1);
  });

  it('진행 중인 방은 스냅샷 보관 기간(3일) 동안 둔다. 끝난 방으로 기록하지 않는다', () => {
    const { store, R, t0 } = seeded('menu');
    expect(store.activeIdleMs).toBe(3 * 24 * 60 * MIN);
    expect(store.cleanupInactiveRooms(t0 + 2 * 24 * 60 * MIN)).toBe(0);
    expect(store.cleanupInactiveRooms(t0 + 4 * 24 * 60 * MIN)).toBe(1);
    expect(store.isFinished(R, '1')).toBe(false);
  });

  it('다른 경로로 지워진 방의 접속 기록은 남지 않는다', () => {
    const { store, R } = seeded('finish');
    const lastSeen = (store as unknown as { lastSeen: Map<string, number> })
      .lastSeen;
    store.noteConnected(R);
    expect(lastSeen.has(R)).toBe(true);
    // 방이 먼저 지워지고(finish 전원 준비, closeRoom, leave) 소켓이 나중에 끊긴다
    store.deleteRoom(R);
    expect(lastSeen.has(R)).toBe(false);
    store.noteDisconnected(R);
    expect(lastSeen.has(R)).toBe(false);
    expect(store.getConnectionCount(R)).toBe(0);
  });

  it('카운트다운 중이거나 전이 중인 방은 건드리지 않는다', () => {
    const { store, R, t0 } = seeded('finish');
    store.updateParticipantReadyState(R, '1', true);
    store.updateParticipantReadyState(R, '2', true);
    expect(store.cleanupInactiveRooms(t0 + 60 * MIN)).toBe(0);
    store.deleteRoom(R);
  });
});

describe('실제 앱: 연결 수를 세서 정리한다', () => {
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('탭이 열려 있으면 남고, 모두 닫으면 지운다', async () => {
    const booted = await bootApp(0, (b) =>
      b
        .overrideProvider(ROOM_SNAPSHOT_STORE)
        .useValue(new MemoryRoomSnapshotStore()),
    );
    app = booted.app;
    const id = `${Date.now() % 100000}6`;
    const R = `announcement:${id}`;
    expect(await seedAnnouncement(booted.port, id, ['11', '12'])).toBe(201);
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    store.setStage(R, 'finish');

    const a = connectUser(booted.port, '11', id);
    clients.push(a);
    await connected(a);
    expect(store.getConnectionCount(R)).toBe(1);
    expect(store.cleanupInactiveRooms(Date.now() + 60 * MIN)).toBe(0);

    a.close();
    await sleep(200);
    expect(store.getConnectionCount(R)).toBe(0);
    expect(store.cleanupInactiveRooms(Date.now() + 11 * MIN)).toBe(1);
    expect(store.getRoom(R)).toBeUndefined();
  });
});
