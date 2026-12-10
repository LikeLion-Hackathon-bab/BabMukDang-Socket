import type { Server } from 'node:http';

/**
 * HTTP 연결 유휴 시간.
 * 앞의 Caddy(reverse_proxy)는 쉬는 연결을 2분 동안 다시 쓴다. Node 기본값은 5초라 Node 가 먼저 닫는다.
 * Caddy 가 막 닫히는 연결로 요청(Socket.IO polling POST, Spring 의 방 API)을 보내면 502 가 난다.
 * 뒤 서버가 프록시보다 오래 기다려야 한다(130초 > 2분).
 * headersTimeout 은 keepAliveTimeout 보다 길어야 쉬던 연결의 다음 요청이 헤더를 받는 중에 끊기지 않는다.
 */
export const HTTP_KEEP_ALIVE_TIMEOUT_MS = 130_000;
export const HTTP_HEADERS_TIMEOUT_MS = 131_000;

export function applyHttpTimeouts(server: Server): void {
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
}
