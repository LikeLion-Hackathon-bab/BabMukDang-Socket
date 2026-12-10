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
import {
  CONNECTION_REPLACED_EVENT,
  RATE_LIMITED_MESSAGE,
  TOO_MANY_CONNECTIONS_MESSAGE,
  WsRateLimiter,
} from 'src/domain/common/ws-rate-limit';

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

describe('사용자별 연결 속도·동시 연결 수 제한', () => {
  let app: INestApplication;
  let port: number;
  let clients: QaClient[] = [];

  /** 붙거나 거절될 때까지 기다린다 */
  const settle = (c: QaClient) =>
    new Promise<string>((resolve) => {
      c.socket.once('connect', () => resolve('connected'));
      c.socket.once('connect_error', (e: Error) => resolve(e.message));
    });

  beforeAll(async () => {
    ({ app, port } = await bootApp());
    expect(await seedAnnouncement(port, '9704', ['1', '2', '3'])).toBe(201);
  });
  afterEach(() => {
    clients.forEach((c) => c.close());
    clients = [];
  });
  afterAll(async () => {
    await app?.close();
  });

  it('붙었다 끊기를 빠르게 반복하면 10번까지만 받고, 다른 사람 화면에 입장 방송도 10번까지만 간다', async () => {
    const other = connectUser(port, '2', '9704');
    clients.push(other);
    await connected(other);
    const results: string[] = [];
    for (let i = 0; i < 15; i++) {
      const c = connectUser(port, '1', '9704');
      results.push(await settle(c));
      c.close();
    }
    await sleep(300);
    expect(results.slice(0, 10)).toEqual(Array(10).fill('connected'));
    expect(results.slice(10)).toEqual(
      Array(5).fill(TOO_MANY_CONNECTIONS_MESSAGE),
    );
    expect(other.of('join-room')).toHaveLength(10);
    // 다른 사용자는 영향이 없다
    const fresh = connectUser(port, '3', '9704');
    clients.push(fresh);
    expect(await settle(fresh)).toBe('connected');
  });

  it('같은 사용자가 6개째 붙으면 가장 오래된 연결을 끊고 새 연결은 받는다', async () => {
    const limiter = app.get(WsRateLimiter);
    const cs: QaClient[] = [];
    for (let i = 0; i < 6; i++) {
      const c = connectUser(port, '3', '9704');
      cs.push(c);
      clients.push(c);
      expect(await settle(c)).toBe('connected');
    }
    await sleep(200);
    expect(cs[0].socket.connected).toBe(false);
    // 끊긴 연결은 까닭을 받는다(화면이 다시 붙지 않게)
    expect(cs[0].of(CONNECTION_REPLACED_EVENT)).toEqual([
      expect.objectContaining({ reason: 'too-many-sockets' }),
    ]);
    expect(
      cs.slice(1).every((c) => c.of(CONNECTION_REPLACED_EVENT).length === 0),
    ).toBe(true);
    expect(cs.slice(1).every((c) => c.socket.connected)).toBe(true);
    expect(limiter.openSockets('3')).toBe(5);
    // 하나를 닫으면 수가 줄어든다
    cs[5].close();
    await sleep(200);
    expect(limiter.openSockets('3')).toBe(4);
  });
});
