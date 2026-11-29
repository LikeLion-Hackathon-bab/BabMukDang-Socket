/**
 * 소켓 이벤트 입력 검사(실제 AppModule + socket.io-client).
 * 전역 ValidationPipe 가 게이트웨이에 걸리지 않아, 전에는 객체·빈 값·아주 긴 채팅이 그대로 저장되고 방송됐다.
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
import { CHAT_TEXT_MAX } from 'src/domain/common/ws-payload';

jest.setTimeout(60_000);

describe('소켓 입력 검사', () => {
  let app: INestApplication;
  let port: number;
  let store: RoomStoreService;
  let a: QaClient;
  let b: QaClient;
  const roomId = 'announcement:9701';

  beforeAll(async () => {
    ({ app, port } = await bootApp());
    store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE);
    expect(await seedAnnouncement(port, '9701', ['1', '2'])).toBe(201);
    a = connectUser(port, '1', '9701');
    b = connectUser(port, '2', '9701');
    await connected(a);
    await connected(b);
    await sleep(200);
  });
  afterAll(async () => {
    a?.close();
    b?.close();
    await app?.close();
  });

  it('잘못된 채팅은 저장·방송하지 않고 보낸 사람에게만 알린다', async () => {
    const since = Date.now();
    a.socket.emit('chat-message', { text: { evil: 1 } });
    a.socket.emit('chat-message', {});
    a.socket.emit('chat-message');
    a.socket.emit('chat-message', { text: '   ' });
    a.socket.emit('chat-message', { text: 'x'.repeat(CHAT_TEXT_MAX + 1) });
    a.socket.emit('chat-message', { text: '  밥 먹자  ' });
    const ok = await b.waitFor<{ text: string }>(
      'chat-message',
      () => true,
      5000,
      since,
    );
    await sleep(200);
    expect(ok.text).toBe('밥 먹자');
    expect(store.getChatMessages(roomId).map((m) => m.text)).toEqual([
      '밥 먹자',
    ]);
    expect(b.of('chat-message')).toHaveLength(1);
    const rejected = a
      .of('action-rejected')
      .filter(
        (p) => (p as { event?: string }).event === 'chat-message',
      ) as Array<{ reason: string; message: string }>;
    expect(rejected).toHaveLength(5);
    expect(rejected.every((r) => r.reason === 'invalid-payload')).toBe(true);
    expect(rejected[4].message).toContain(`${CHAT_TEXT_MAX}자`);
    expect(b.of('action-rejected')).toHaveLength(0);
    expect(a.of('exception')).toHaveLength(0);
  });

  it('준비 상태는 불리언만 받는다', async () => {
    a.socket.emit('ready-state', { isReady: 'false' });
    a.socket.emit('ready-state');
    await sleep(300);
    const me = store.getParticipants(roomId).get('1');
    expect(me?.ready).toBe(false);
    expect(a.of('exception')).toHaveLength(0);
    expect(
      a
        .of('action-rejected')
        .filter((p) => (p as { event?: string }).event === 'ready-state'),
    ).toHaveLength(2);
  });

  it('64KB 가 넘는 메시지는 서버가 받지 않는다', async () => {
    const c = connectUser(port, '1', '9701');
    await connected(c);
    const closed = new Promise<string>((r) =>
      c.socket.once('disconnect', (reason) => r(reason)),
    );
    c.socket.emit('chat-message', { text: 'x'.repeat(70 * 1024) });
    expect(await closed).toBe('transport close');
    c.close();
    expect(
      store
        .getChatMessages(roomId)
        .every((m) => (m.text ?? '').length <= CHAT_TEXT_MAX),
    ).toBe(true);
  });
});
