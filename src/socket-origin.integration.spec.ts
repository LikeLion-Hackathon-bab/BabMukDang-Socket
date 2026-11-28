/** 재리뷰 R2-2: WebSocket 핸드셰이크도 CLIENT_ORIGIN 목록으로 막는다 */
import type { INestApplication } from '@nestjs/common';
import { io } from 'socket.io-client';
import {
  bootApp,
  seedAnnouncement,
  token,
} from 'src/domain/room/integration/harness';

jest.setTimeout(30_000);

describe('Socket.IO Origin 확인', () => {
  let app: INestApplication;
  let port: number;
  beforeAll(async () => {
    process.env.CLIENT_ORIGIN = 'https://good.app';
    ({ app, port } = await bootApp(0));
    await seedAnnouncement(port, '501', ['1']);
  });
  afterAll(async () => {
    delete process.env.CLIENT_ORIGIN;
    await app.close();
  });

  const tryConnect = (origin?: string) =>
    new Promise<'connected' | string>((resolve) => {
      const s = io(`http://127.0.0.1:${port}/announcement`, {
        query: { roomId: '501' },
        auth: { token: token('1') },
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
        extraHeaders: origin ? { Origin: origin } : {},
      });
      s.on('connect', () => {
        s.close();
        resolve('connected');
      });
      s.on('connect_error', (e: Error) => {
        s.close();
        resolve(e.message);
      });
    });

  it('목록에 없는 Origin 은 WebSocket 연결도 거부한다', async () => {
    expect(await tryConnect('https://evil.example')).not.toBe('connected');
  });
  it('목록의 Origin(대소문자 무관)과 Origin 없는 연결은 허용한다', async () => {
    expect(await tryConnect('https://GOOD.app')).toBe('connected');
    expect(await tryConnect()).toBe('connected');
  });
});
