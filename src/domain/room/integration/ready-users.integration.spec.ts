/**
 * 실제 앱 + socket.io 클라이언트로 ready-users(대기실 재촉 알림이 아직 안 온 친구를 고를 때 씀)
 * - ack 로 지금 준비한 사람 id 를 돌려준다
 * - 준비를 풀면 빠진다
 */
import type { INestApplication } from '@nestjs/common';
import {
  bootApp,
  connected,
  connectUser,
  type QaClient,
  seedAnnouncement,
} from './harness';

jest.setTimeout(30_000);

const readyUsers = (c: QaClient) =>
  c.socket.timeout(3000).emitWithAck('ready-users', {}) as Promise<{
    readyUserIds: string[];
  }>;

describe('ready-users', () => {
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('준비한 사람 id 만 돌려준다', async () => {
    const boot = await bootApp();
    app = boot.app;
    const room = `${Date.now() % 100000}`;
    expect(await seedAnnouncement(boot.port, room, ['31', '32', '33'])).toBe(
      201,
    );
    const a = connectUser(boot.port, '31', room);
    const b = connectUser(boot.port, '32', room);
    clients = [a, b];
    await Promise.all([connected(a), connected(b)]);
    await a.waitFor('ready-state-changed');

    expect(await readyUsers(a)).toEqual({ readyUserIds: [] });
    a.socket.emit('ready-state', { isReady: true });
    await b.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 1,
    );
    expect(await readyUsers(b)).toEqual({ readyUserIds: ['31'] });

    a.socket.emit('ready-state', { isReady: false });
    await b.waitFor<{ readyCount: number }>(
      'ready-state-changed',
      (p) => p.readyCount === 0,
    );
    expect(await readyUsers(b)).toEqual({ readyUserIds: [] });
  });
});
