#!/usr/bin/env node
/**
 * 로컬 부하 측정: 방 N 개에 사람 U 명씩 붙여 채팅·준비 버튼을 보내고
 * 응답 시간(ack), 방송이 다른 사람에게 닿는 시간, 받은 메시지 크기, 서버 CPU·메모리를 잰다.
 * 운영 서버에는 돌리지 않는다. 로컬에서 띄운 서버(node dist/main)에만 쓴다.
 *
 *   JWT_SECRET=... ROOM_RESULT_KEY=... node scripts/load/socket-load.mjs \
 *     --url http://127.0.0.1:3999 --rooms 20 --users 4 --seconds 20 --pid <서버 pid>
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { io } from 'socket.io-client';

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const URL_ = arg('url', 'http://127.0.0.1:3999');
const ROOMS = Number(arg('rooms', 10));
const USERS = Number(arg('users', 4));
const SECONDS = Number(arg('seconds', 20));
const PID = arg('pid');
const TRANSPORT = arg('transport', 'websocket');
const CHAT_MS = Number(arg('chat-ms', 1000));
const READY_MS = Number(arg('ready-ms', 2000));
const SECRET = process.env.JWT_SECRET;
const ROOM_KEY = process.env.ROOM_RESULT_KEY;
if (!SECRET || !ROOM_KEY) throw new Error('JWT_SECRET, ROOM_RESULT_KEY 필요');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(sub) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({
    sub,
    username: `load${sub}`,
    role: 'ROLE_MEMBER',
    email: `${sub}@load.test`,
    iat: now,
    exp: now + 3600,
  });
  const sig = createHmac('sha256', SECRET)
    .update(`${head}.${body}`)
    .digest('base64url');
  return `${head}.${body}.${sig}`;
}

function cpuOf(pid) {
  if (!pid) return null;
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
  // utime(14), stime(15) 은 ') ' 뒤에서 12, 13 번째
  const ticks = Number(f[11]) + Number(f[12]);
  const rss = /VmRSS:\s+(\d+)/.exec(
    readFileSync(`/proc/${pid}/status`, 'utf8'),
  )[1];
  return { ticks, rssKb: Number(rss) };
}

const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function seed(postId, userIds) {
  const res = await fetch(`${URL_}/api/announcement/${postId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Room-Key': ROOM_KEY },
    body: JSON.stringify({
      announcementId: postId,
      location: '서울 마포구',
      meetingAt: '2026-12-31T12:00',
      participants: userIds.map((u) => ({
        userId: u,
        userName: `load${u}`,
        userProfileImageURL: '',
      })),
      recentMenu: userIds.map((u) => ({ userId: u, menu: [] })),
    }),
  });
  if (res.status >= 300) throw new Error(`seed ${postId} → ${res.status}`);
}

const sizes = new Map(); // event -> number[]
const ackMs = [];
const fanoutMs = [];
let received = 0;
let receivedBytes = 0;

async function main() {
  const clients = [];
  for (let r = 0; r < ROOMS; r++) {
    const postId = String(90000 + r);
    const users = Array.from({ length: USERS }, (_, i) =>
      String(r * 100 + i + 1),
    );
    await seed(postId, users);
    for (const u of users) {
      const s = io(`${URL_}/announcement`, {
        query: { roomId: postId },
        auth: { token: jwt(u) },
        transports:
          TRANSPORT === 'polling' ? ['polling', 'websocket'] : ['websocket'],
        forceNew: true,
        reconnection: false,
      });
      s.onAny((ev, payload) => {
        const n = JSON.stringify(payload ?? null).length;
        received += 1;
        receivedBytes += n;
        if (!sizes.has(ev)) sizes.set(ev, []);
        sizes.get(ev).push(n);
        if (ev === 'chat-message' && typeof payload?.text === 'string') {
          const t = Number(payload.text.split(':')[1]);
          if (t) fanoutMs.push(Date.now() - t);
        }
      });
      clients.push({ s, u });
    }
  }
  await Promise.all(
    clients.map(
      ({ s }) =>
        new Promise((ok, bad) => {
          if (s.connected) return ok();
          s.once('connect', ok);
          s.once('connect_error', (e) => bad(e));
        }),
    ),
  );
  await new Promise((r) => setTimeout(r, 1000));
  const startCpu = cpuOf(PID);
  const t0 = Date.now();
  sizes.clear();
  received = 0;
  receivedBytes = 0;
  const timers = [];
  let ready = false;
  for (const [i, { s }] of clients.entries()) {
    // 모두 같은 순간에 보내지 않게 흩는다
    const jitter = (i * 37) % CHAT_MS;
    timers.push(
      setTimeout(() => {
        timers.push(
          setInterval(() => {
            const sent = Date.now();
            s.timeout(5000).emit(
              'chat-message',
              {
                text: `t:${sent}:${'가'.repeat(20)}`,
                clientMessageId: `c${sent}${i}`,
              },
              (err) => {
                if (!err) ackMs.push(Date.now() - sent);
              },
            );
          }, CHAT_MS),
        );
        timers.push(
          setInterval(() => {
            ready = !ready;
            s.emit('ready-state', { isReady: ready });
          }, READY_MS),
        );
      }, jitter),
    );
  }
  await new Promise((r) => setTimeout(r, SECONDS * 1000));
  timers.forEach((t) => clearInterval(t));
  const endCpu = cpuOf(PID);
  const elapsed = (Date.now() - t0) / 1000;
  const bySize = Object.fromEntries(
    [...sizes].map(([ev, xs]) => [
      ev,
      { n: xs.length, p50: pct(xs, 50), max: Math.max(...xs) },
    ]),
  );
  const out = {
    rooms: ROOMS,
    users: USERS,
    sockets: clients.length,
    transport: TRANSPORT,
    seconds: Math.round(elapsed),
    receivedPerSec: Math.round(received / elapsed),
    receivedKBPerSec: Math.round(receivedBytes / elapsed / 1024),
    ackMs: { n: ackMs.length, p50: pct(ackMs, 50), p99: pct(ackMs, 99) },
    fanoutMs: {
      n: fanoutMs.length,
      p50: pct(fanoutMs, 50),
      p99: pct(fanoutMs, 99),
    },
    serverCpuPct:
      startCpu && endCpu
        ? Math.round(((endCpu.ticks - startCpu.ticks) / 100 / elapsed) * 1000) /
          10
        : null,
    serverRssMb: endCpu ? Math.round(endCpu.rssKb / 1024) : null,
    payloadBytes: bySize,
  };
  console.log(JSON.stringify(out, null, 1));
  clients.forEach(({ s }) => s.close());
  setTimeout(() => process.exit(0), 200);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
