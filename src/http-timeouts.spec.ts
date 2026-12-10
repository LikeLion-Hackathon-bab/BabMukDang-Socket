import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  applyHttpTimeouts,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
} from './http-timeouts';

jest.setTimeout(15_000);

describe('HTTP 연결 유휴 시간', () => {
  it('Caddy 의 유휴 2분보다 길고, headersTimeout 은 그보다 길며 requestTimeout 안이다', () => {
    const server = http.createServer();
    applyHttpTimeouts(server);
    expect(server.keepAliveTimeout).toBe(HTTP_KEEP_ALIVE_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBeGreaterThan(120_000);
    expect(server.headersTimeout).toBe(HTTP_HEADERS_TIMEOUT_MS);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
  });

  it('Node 기본값(5초)을 넘겨 쉬어도 같은 연결을 다시 쓴다', async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => res.end('ok'));
    server.on('connection', () => connections++);
    applyHttpTimeouts(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () =>
      new Promise<void>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, agent }, (res) => {
            res.resume();
            res.on('end', () => resolve());
          })
          .on('error', reject);
      });
    try {
      await get();
      await new Promise((r) => setTimeout(r, 6_000));
      await get();
      expect(connections).toBe(1);
    } finally {
      agent.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});
