/**
 * 공고(/announcement)·초대(/invitation) 게이트웨이의 소켓 계약을 고정한다.
 * 두 게이트웨이의 공통 코드를 한곳으로 모을 때 화면이 받는 것이 바뀌지 않았는지 보는 시험이다.
 *  (c1) 받는 이벤트 이름 목록. 같은 이름이 두 번 등록되지 않는다(상속하면 두 번 걸릴 수 있다)
 *  (c2) 연결 직후 보내는 이벤트 순서와 값의 모양
 *  (c3) 다른 사람이 들어오고 나갈 때 보내는 이벤트(join-room 은 남은 사람에게만. 들어온 사람은 initial-state-response 로 받는다)
 *  (c4) 잘못된 입력은 처리하지 않고 action-rejected(invalid), 채팅 ack 는 {ok:false}
 *  (c5) 연결 거절 문구(토큰 없음, 들어갈 방 없음)와 roomId 없이 붙으면 내 방을 찾아 줌
 *  (c6) 틀린 토큰 연결은 WARN 을 간격마다 한 줄만 남김
 */
import type { INestApplication } from '@nestjs/common';
import { MetadataScanner } from '@nestjs/core';
import { GatewayMetadataExplorer } from '@nestjs/websockets/gateway-metadata-explorer.js';
import { io } from 'socket.io-client';
import {
  bootApp,
  connected,
  connectUser,
  QA_ENV,
  type QaClient,
  seedAnnouncement,
  sleep,
} from 'src/domain/room/integration/harness';
import { AnnouncementGateway } from './announcement.gateway';
import { InvitationGateway } from './invitation.gateway';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';

jest.setTimeout(60_000);

/** 두 게이트웨이 모두 받는 이벤트 */
const COMMON_EVENTS = [
  'add-location-candidate',
  'chat-message',
  'chat-sync',
  'exclude-menu',
  'extend-stage',
  'name-restaurant',
  'pick-menu',
  'pick-restaurant',
  'ready-state',
  'ready-users',
  'recoordinate',
  'remove-location',
  'reroll-menu',
  'sync-room',
  'vote-location',
];

/** 연결 직후 들어온 사람이 받는 이벤트(순서대로) */
const CONNECT_SEQUENCE = [
  'chat-messages',
  'chat-features',
  'stage-changed',
  'initial-state-response',
  'room-assigned',
  'final-state-response',
  'ready-state-changed',
];

let seq = 0;
const newRoomId = () => `${(Date.now() % 100000) * 10 + (seq++ % 10)}`;

async function seedInvitation(
  port: number,
  invitationId: string,
  userIds: string[],
): Promise<number> {
  const res = await fetch(
    `http://127.0.0.1:${port}/api/invitation/${invitationId}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
      },
      body: JSON.stringify({
        invitationId,
        participants: userIds.map((u) => ({
          userId: u,
          username: `user${u}`,
          userProfileImageURL: '',
        })),
        recentMenu: userIds.map((u) => ({ userId: u, menu: [] })),
      }),
    },
  );
  return res.status;
}

const NAMESPACES = [
  {
    ns: 'announcement',
    gateway: AnnouncementGateway,
    events: COMMON_EVENTS,
    seed: (port: number, id: string, users: string[]) =>
      seedAnnouncement(port, id, users),
    initialKeys: ['locationInitial', 'meetingAt', 'participants'],
  },
  {
    ns: 'invitation',
    gateway: InvitationGateway,
    events: [...COMMON_EVENTS, 'pick-dates', 'pick-times'].sort(),
    seed: seedInvitation,
    initialKeys: ['participants'],
  },
] as const;

describe('namespace gateway socket contract', () => {
  let app: INestApplication;
  let port: number;
  const clients: QaClient[] = [];
  const join = async (ns: string, userId: string, roomId: string) => {
    const c = connectUser(port, userId, roomId, ns);
    clients.push(c);
    await connected(c);
    return c;
  };

  beforeAll(async () => {
    ({ app, port } = await bootApp());
  });
  afterEach(() => {
    clients.splice(0).forEach((c) => c.close());
  });
  afterAll(async () => {
    await app.close();
  });

  describe.each(NAMESPACES)('/$ns', (spec) => {
    it('(c1) 받는 이벤트 이름이 그대로이고 한 번씩만 등록된다', () => {
      const explorer = new GatewayMetadataExplorer(new MetadataScanner());
      const names = explorer
        .explore(app.get(spec.gateway))
        .map((h) => String(h.message));
      expect([...names].sort()).toEqual([...spec.events].sort());
      expect(new Set(names).size).toBe(names.length);
    });

    it('(c2) 연결 직후 이벤트 순서와 값의 모양', async () => {
      const roomId = newRoomId();
      expect(await spec.seed(port, roomId, ['1', '2'])).toBe(201);
      const a = await join(spec.ns, '1', roomId);
      await a.waitFor('ready-state-changed');
      await sleep(150);
      const names = a.events.map((e) => e.ev);
      expect(names.slice(0, CONNECT_SEQUENCE.length)).toEqual(CONNECT_SEQUENCE);
      // join-room 은 남은 사람에게만 보낸다. 들어온 사람은 initial-state-response 의 명단을 쓴다(#261)
      expect(names.filter((n) => n === 'join-room')).toHaveLength(0);

      expect(a.of('chat-messages')[0]).toEqual([]);
      expect(a.of('chat-features')[0]).toEqual({ ack: true, lastSeq: 0 });
      const stage = a.of('stage-changed')[0] as Record<string, unknown>;
      expect(stage.stage).toBe('waiting');
      expect(typeof stage.updatedAt).toBe('number');
      const initial = a.of('initial-state-response')[0] as Record<
        string,
        unknown
      >;
      expect(Object.keys(initial).sort()).toEqual([...spec.initialKeys]);
      expect(
        (initial.participants as Array<{ userId: string }>)
          .map((p) => p.userId)
          .sort(),
      ).toEqual(['1', '2']);
      if (spec.ns === 'announcement') {
        expect(initial.locationInitial).toBe('서울 마포구');
        expect(initial.meetingAt).toBe('2026-12-01T12:00');
      }
      expect(a.of('room-assigned')[0]).toEqual({ roomId });
      expect(a.of('final-state-response')[0]).toEqual({
        roomId: `${spec.ns}:${roomId}`,
        finalState: expect.objectContaining({ date: '', time: '' }),
      });
    });

    it('(c3) 들어오고 나갈 때 남은 사람에게 명단을 보낸다', async () => {
      const roomId = newRoomId();
      expect(await spec.seed(port, roomId, ['1', '2'])).toBe(201);
      const a = await join(spec.ns, '1', roomId);
      await a.waitFor('ready-state-changed');
      const b = await join(spec.ns, '2', roomId);
      const joined = await a.waitFor<Array<{ userId: string }>>('join-room');
      expect(joined.map((p) => p.userId).sort()).toEqual(['1', '2']);
      await b.waitFor('ready-state-changed');
      await sleep(150);
      expect(b.of('join-room')).toHaveLength(0);

      b.close();
      const left = await a.waitFor<Array<{ userId: string }>>('leave-room');
      // 연결이 끊겨도 참여자 명단에서 빠지지 않는다(나가기는 Spring 알림으로만)
      expect(left.map((p) => p.userId).sort()).toEqual(['1', '2']);
    });

    it('(c4) 모양이 틀린 입력은 처리하지 않고 보낸 사람에게만 알린다', async () => {
      const roomId = newRoomId();
      expect(await spec.seed(port, roomId, ['1', '2'])).toBe(201);
      const a = await join(spec.ns, '1', roomId);
      const b = await join(spec.ns, '2', roomId);
      await a.waitFor('ready-state-changed');
      await b.waitFor('ready-state-changed');
      const since = Date.now();

      a.socket.emit('ready-state', { isReady: 'yes' });
      const rejected = await a.waitFor<Record<string, unknown>>(
        'action-rejected',
        undefined,
        5000,
        since,
      );
      expect(rejected).toEqual(
        expect.objectContaining({ reason: 'invalid', stage: 'waiting' }),
      );

      const ack = (await a.socket
        .timeout(5000)
        .emitWithAck('chat-message', { text: '' })) as unknown;
      expect(ack).toEqual({ ok: false, reason: 'invalid' });

      await sleep(150);
      expect(
        b.events.filter((e) => e.at >= since && e.ev === 'action-rejected'),
      ).toEqual([]);
      expect(a.of('chat-message')).toEqual([]);
    });

    it('(c5) 연결 거절과 roomId 없이 붙기', async () => {
      const noToken = io(`http://127.0.0.1:${port}/${spec.ns}`, {
        query: { roomId: '1' },
        transports: ['websocket'],
        reconnection: false,
        forceNew: true,
      });
      const err = await new Promise<string>((r) =>
        noToken.once('connect_error', (e: Error) => r(e.message)),
      );
      noToken.close();
      expect(err).toBe('Unauthorized: token missing');

      const stranger = connectUser(port, '9999', '', spec.ns);
      clients.push(stranger);
      await new Promise<void>((r) =>
        stranger.socket.once('connect_error', () => r()),
      );
      expect(stranger.errors[0]).toBe('No room found for this user');

      const roomId = newRoomId();
      expect(await spec.seed(port, roomId, ['8801'])).toBe(201);
      const me = await join(spec.ns, '8801', '');
      expect(await me.waitFor('room-assigned')).toEqual({ roomId });
    });

    it('(c6) 틀린 토큰 연결 20번은 ERROR 없이 WARN 한 줄만 남긴다', async () => {
      const logger = app.get(WsLogger);
      const warn = jest.spyOn(logger, 'warn');
      const error = jest.spyOn(logger, 'error');
      try {
        for (let i = 0; i < 20; i++) {
          const bad = io(`http://127.0.0.1:${port}/${spec.ns}`, {
            query: { roomId: '1' },
            auth: { token: 'not-a-jwt' },
            transports: ['websocket'],
            reconnection: false,
            forceNew: true,
          });
          const err = await new Promise<string>((r) =>
            bad.once('connect_error', (e: Error) => r(e.message)),
          );
          bad.close();
          expect(err).toBe('Unauthorized: invalid token');
        }
        const lines = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((m) => m.includes('invalid token'));
        expect(lines).toEqual(['Rejected 1 connection(s): invalid token']);
        expect(error).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    });
  });
});
