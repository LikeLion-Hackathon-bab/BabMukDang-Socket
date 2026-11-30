/**
 * 정지·탈퇴·모든 기기 로그아웃한 회원(실제 AppModule + socket.io-client, 가짜 Spring 내 정보 API).
 * 전에는 소켓이 토큰의 서명·만료만 봐서, Spring 이 막은 회원도 남은 토큰 수명 동안 붙을 수 있었다.
 */
import type { INestApplication } from '@nestjs/common';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  bootApp,
  connected,
  connectUser,
  type QaClient,
  seedAnnouncement,
  sleep,
  token,
} from './harness';

jest.setTimeout(60_000);

describe('회원 상태 확인', () => {
  let app: INestApplication;
  let port: number;
  let spring: http.Server;
  let clients: QaClient[] = [];
  const suspended = new Set<string>();
  const calls: string[] = [];
  const prev = process.env.SPRING_API_SERVER;

  beforeAll(async () => {
    // Spring JwtVerificationFilter 처럼 정지 회원은 403 MEMBER_SUSPENDED
    spring = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? '';
      const sub = (
        JSON.parse(
          Buffer.from(auth.split('.')[1] ?? '', 'base64url').toString() || '{}',
        ) as { sub?: string }
      ).sub;
      calls.push(`${req.method} ${req.url} ${sub}`);
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/api/v1/members/me/profile') {
        res.statusCode = 404;
        return res.end('{}');
      }
      if (sub && suspended.has(sub)) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ code: 'MEMBER_SUSPENDED' }));
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ code: 'SUCCESS' }));
    });
    await new Promise<void>((r) => spring.listen(0, '127.0.0.1', r));
    const sp = (spring.address() as AddressInfo).port;
    process.env.SPRING_API_SERVER = `http://127.0.0.1:${sp}/api/v1`;
    ({ app, port } = await bootApp());
    expect(await seedAnnouncement(port, '9801', ['1', '2'])).toBe(201);
  });
  afterEach(() => {
    clients.forEach((c) => c.close());
    clients = [];
  });
  afterAll(async () => {
    await app?.close();
    await new Promise((r) => spring.close(r));
    process.env.SPRING_API_SERVER = prev;
  });

  it('정지된 회원은 명단에 있어도 소켓 연결을 받지 않는다', async () => {
    suspended.add('2');
    const ok = connectUser(port, '1', '9801');
    const blocked = connectUser(port, '2', '9801');
    clients = [ok, blocked];
    await connected(ok);
    await sleep(800);
    expect(blocked.socket.connected).toBe(false);
    expect(blocked.errors.join(',')).toContain('member not active');
    expect(calls).toContain('GET /api/v1/members/me/profile 2');
  });

  it('정지된 회원은 사진 업로드 서명도 받지 못한다', async () => {
    suspended.add('2');
    const res = await fetch(
      `http://127.0.0.1:${port}/uploads/presign-article`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${token('2')}`,
        },
        body: JSON.stringify({ contentType: 'image/jpeg', size: 1000 }),
      },
    );
    expect(res.status).toBe(401);
  });
});
