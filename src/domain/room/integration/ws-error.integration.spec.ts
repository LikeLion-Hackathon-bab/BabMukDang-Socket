/**
 * 소켓 처리 중 오류(실제 AppModule + socket.io-client).
 * 전역 APP_INTERCEPTOR 는 게이트웨이에 걸리지 않아, 오류가 나면 Nest 기본 'exception' 이벤트가 갔다.
 * 화면은 그 이벤트를 듣지 않아 아무 안내도 없었다. 이제 보낸 사람에게 action-rejected(server-error)가 간다.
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
import { WS_SERVER_ERROR_MESSAGE } from 'src/domain/common/ws-error.interceptor';

jest.setTimeout(60_000);

describe('소켓 처리 중 오류', () => {
  let app: INestApplication;
  let port: number;
  let clients: QaClient[] = [];

  beforeAll(async () => {
    ({ app, port } = await bootApp());
    expect(await seedAnnouncement(port, '9704', ['1', '2'])).toBe(201);
  });
  afterEach(() => {
    clients.forEach((c) => c.close());
    clients = [];
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('처리 중 오류는 보낸 사람에게만 action-rejected(server-error)로 알린다', async () => {
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    jest.spyOn(store, 'addChatMessage').mockImplementation(() => {
      throw new Error('[announcement:9704] boom');
    });
    const sender = connectUser(port, '1', '9704');
    const other = connectUser(port, '2', '9704');
    clients = [sender, other];
    await Promise.all(clients.map((c) => connected(c)));

    sender.socket.emit('chat-message', { text: '안녕' });
    const rejected = await sender.waitFor('action-rejected');
    expect(rejected).toEqual({
      reason: 'server-error',
      event: 'chat-message',
      message: WS_SERVER_ERROR_MESSAGE,
    });
    await sleep(200);
    // Nest 기본 오류 이벤트와 원래 오류 문장은 화면에 가지 않는다
    expect(sender.of('exception')).toHaveLength(0);
    expect(JSON.stringify(sender.events)).not.toContain('boom');
    expect(other.of('action-rejected')).toHaveLength(0);
    expect(other.of('chat-message')).toHaveLength(0);
    expect(sender.socket.connected).toBe(true);
  });

  it('오류가 없으면 아무것도 바뀌지 않는다', async () => {
    const sender = connectUser(port, '1', '9704');
    const other = connectUser(port, '2', '9704');
    clients = [sender, other];
    await Promise.all(clients.map((c) => connected(c)));
    sender.socket.emit('chat-message', { text: '밥 먹자' });
    await other.waitFor('chat-message');
    expect(sender.of('action-rejected')).toHaveLength(0);
  });
});
