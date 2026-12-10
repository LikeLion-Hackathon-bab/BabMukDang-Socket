/**
 * 스냅샷 모아 쓰기(snapshotFlushMs)와 종료.
 * 운영은 바뀐 방을 0.5초 모아 쓴다. 그 사이에 배포(SIGTERM → app.close)가 와도 마지막 변경이 저장소에 남아야 한다.
 * REDIS_TEST_URL 이 있으면 실제 Redis 로, 없으면 메모리 저장소로 본다.
 */
import type { INestApplication } from '@nestjs/common';
import type { TestingModuleBuilder } from '@nestjs/testing';
import {
  bootApp,
  connected,
  connectUser,
  type QaClient,
  seedAnnouncement,
} from './harness';
import type { RoomStoreService } from 'src/domain/room';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import {
  MemoryRoomSnapshotStore,
  ROOM_SNAPSHOT_STORE,
} from '../persistence/room-snapshot.store';

jest.setTimeout(30_000);

function snapshotOverride():
  ((b: TestingModuleBuilder) => TestingModuleBuilder) | undefined {
  if (process.env.REDIS_TEST_URL) {
    process.env.REDIS_URL = process.env.REDIS_TEST_URL;
    return undefined;
  }
  const shared = new MemoryRoomSnapshotStore();
  return (b) => b.overrideProvider(ROOM_SNAPSHOT_STORE).useValue(shared);
}

describe('스냅샷 모아 쓰기와 종료', () => {
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('모아 쓰기 타이머가 남은 채 종료해도 마지막 채팅이 다음 기동 때 살아 있다', async () => {
    const customize = snapshotOverride();
    const roomId = `${Date.now() % 100000}7`;
    let booted = await bootApp(0, customize);
    app = booted.app;
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    // 운영 값. 시험 기본값(0)은 같은 틱만 모은다
    store.snapshotFlushMs = 500;
    expect(await seedAnnouncement(booted.port, roomId, ['21', '22'])).toBe(201);
    clients = ['21', '22'].map((u) => connectUser(booted.port, u, roomId));
    await Promise.all(clients.map((c) => connected(c)));
    await new Promise((r) => setTimeout(r, 600)); // 입장까지는 저장된 상태

    clients[0].socket.emit('chat-message', { text: 'last-words' });
    await clients[1].waitFor('chat-message');
    // 0.5초를 기다리지 않고 바로 종료한다
    clients.forEach((c) => c.close());
    clients = [];
    await app.close();
    app = undefined;

    booted = await bootApp(0, customize);
    app = booted.app;
    const again = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    const texts = again
      .getChatMessages(`announcement:${roomId}`)
      .map((m) => m.text);
    expect(texts).toContain('last-words');
  });
});
