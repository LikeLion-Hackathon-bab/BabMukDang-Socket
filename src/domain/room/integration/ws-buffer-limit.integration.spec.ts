/**
 * 소켓 메시지 크기 제한(실제 AppModule + socket.io-client).
 * 기본 1MB 였을 때는 70KB 채팅도 서버가 받았다.
 */
import type { INestApplication } from '@nestjs/common';
import {
  bootApp,
  connected,
  connectUser,
  seedAnnouncement,
  sleep,
} from './harness';
import type { RoomStoreService } from 'src/domain/room';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';

jest.setTimeout(60_000);

describe('소켓 메시지 크기 제한', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    ({ app, port } = await bootApp());
    expect(await seedAnnouncement(port, '9702', ['1', '2'])).toBe(201);
  });
  afterAll(async () => {
    await app?.close();
  });

  it('64KB 가 넘는 메시지는 연결을 끊고 저장하지 않는다', async () => {
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    const c = connectUser(port, '1', '9702');
    await connected(c);
    const closed = new Promise<string>((r) =>
      c.socket.once('disconnect', (reason) => r(reason)),
    );
    c.socket.emit('chat-message', { text: 'x'.repeat(70 * 1024) });
    expect(await closed).toBe('transport close');
    c.close();
    expect(store.getChatMessages('announcement:9702')).toHaveLength(0);
  });

  it('보통 크기 메시지는 그대로 받는다', async () => {
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    const c = connectUser(port, '2', '9702');
    await connected(c);
    c.socket.emit('chat-message', { text: '밥 먹자' });
    await sleep(300);
    expect(c.socket.connected).toBe(true);
    expect(
      store.getChatMessages('announcement:9702').map((m) => m.text),
    ).toEqual(['밥 먹자']);
    c.close();
  });
});
