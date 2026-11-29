/**
 * 소켓 이벤트 속도 제한(실제 AppModule + socket.io-client).
 * 전에는 한 소켓이 채팅을 끝없이 보내도 모두 저장·방송했다.
 */
import type { INestApplication } from '@nestjs/common';
import {
  bootApp,
  connected,
  connectUser,
  type QaClient,
  seedAnnouncement,
  sleep,
} from './harness';
import type { RoomStoreService } from 'src/domain/room';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import { RATE_LIMITED_MESSAGE } from 'src/domain/common/ws-rate-limit';

jest.setTimeout(60_000);

describe('소켓 이벤트 속도 제한', () => {
  let app: INestApplication;
  let port: number;
  let clients: QaClient[] = [];

  beforeAll(async () => {
    ({ app, port } = await bootApp());
    expect(await seedAnnouncement(port, '9703', ['1', '2'])).toBe(201);
  });
  afterEach(() => {
    clients.forEach((c) => c.close());
    clients = [];
  });
  afterAll(async () => {
    await app?.close();
  });

  it('채팅을 한 번에 15개 보내면 10개만 저장·방송하고 보낸 사람에게 한 번 알린다', async () => {
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    const sender = connectUser(port, '1', '9703');
    const other = connectUser(port, '2', '9703');
    clients = [sender, other];
    await Promise.all(clients.map((c) => connected(c)));

    for (let i = 0; i < 15; i++)
      sender.socket.emit('chat-message', { text: `m${i}` });
    await sleep(500);

    expect(store.getChatMessages('announcement:9703')).toHaveLength(10);
    expect(other.of('chat-message')).toHaveLength(10);
    const rejected = sender.of('action-rejected');
    expect(rejected).toEqual([
      {
        reason: 'rate-limited',
        event: 'chat-message',
        stage: 'waiting',
        message: RATE_LIMITED_MESSAGE,
      },
    ]);
    // 끊지 않는다. 다른 이벤트는 계속 받는다
    expect(sender.socket.connected).toBe(true);
    sender.socket.emit('ready-state', { isReady: true });
    await other.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 1,
    );
  });
});
