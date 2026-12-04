/**
 * 실제 앱 + socket.io 클라이언트로 채팅 ACK·중복 방지·메시지 번호(TC-D079, E2E-16-E01)
 * - ack 콜백으로 {ok, messageId, seq} 를 받는다
 * - 같은 clientMessageId 를 두 번 보내면 메시지는 하나, ack 는 같다
 * - 번호는 1씩 오르고 chat-sync 는 afterSeq 다음 것만 준다
 * - 콜백 없이 보내는 옛 화면도 그대로 동작한다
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

jest.setTimeout(30_000);

type Ack = {
  ok: boolean;
  messageId?: string;
  seq?: number;
  clientMessageId?: string;
  reason?: string;
};
type Msg = { messageId: string; seq?: number; text: string };

const ask = <T>(c: QaClient, ev: string, payload: unknown) =>
  c.socket.timeout(3000).emitWithAck(ev, payload) as Promise<T>;

describe('채팅 ACK·중복 방지·번호', () => {
  let app: INestApplication | undefined;
  let clients: QaClient[] = [];
  afterEach(async () => {
    clients.forEach((c) => c.close());
    clients = [];
    if (app) await app.close();
    app = undefined;
  });

  it('같은 id 재전송은 하나로, ack·번호·chat-sync 가 맞다', async () => {
    const boot = await bootApp();
    app = boot.app;
    const room = `${Date.now() % 100000}`;
    expect(await seedAnnouncement(boot.port, room, ['21', '22'])).toBe(201);
    const a = connectUser(boot.port, '21', room);
    const b = connectUser(boot.port, '22', room);
    clients = [a, b];
    await Promise.all([connected(a), connected(b)]);
    await a.waitFor('chat-messages');
    expect(await a.waitFor('chat-features')).toEqual({ ack: true, lastSeq: 0 });

    const first = await ask<Ack>(a, 'chat-message', {
      text: '안녕',
      clientMessageId: 'cid-1',
    });
    expect(first).toEqual(
      expect.objectContaining({ ok: true, seq: 1, clientMessageId: 'cid-1' }),
    );
    // ack 를 못 받았다고 보고 같은 id 로 다시 보냄
    const again = await ask<Ack>(a, 'chat-message', {
      text: '안녕',
      clientMessageId: 'cid-1',
    });
    expect(again).toEqual(first);
    // 옛 화면(콜백·id 없음)
    a.socket.emit('chat-message', { text: '두 번째' });
    const third = await ask<Ack>(a, 'chat-message', {
      text: '세 번째',
      clientMessageId: 'cid-3',
    });
    expect(third.seq).toBe(3);
    await sleep(200);
    const got = b.of('chat-message') as Msg[];
    expect(got.map((m) => m.text)).toEqual(['안녕', '두 번째', '세 번째']);
    expect(got.map((m) => m.seq)).toEqual([1, 2, 3]);

    const sync = await ask<{ messages: Msg[]; lastSeq: number }>(
      b,
      'chat-sync',
      {
        afterSeq: 1,
      },
    );
    expect(sync.lastSeq).toBe(3);
    expect(sync.messages.map((m) => m.seq)).toEqual([2, 3]);

    // 잘못된 입력은 {ok:false}
    const bad = await ask<Ack>(a, 'chat-message', {
      text: '  ',
      clientMessageId: 'cid-4',
    });
    expect(bad).toEqual({ ok: false, reason: 'invalid' });
    const badId = await ask<Ack>(a, 'chat-message', {
      text: '글',
      clientMessageId: 'x'.repeat(65),
    });
    expect(badId.ok).toBe(false);

    // 다시 들어온 사람은 번호가 붙은 기록을 받는다
    const b2 = connectUser(boot.port, '22', room);
    clients.push(b2);
    const history = await b2.waitFor<Msg[]>('chat-messages');
    expect(history.map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  it('extend-stage·sync-room 을 실제 소켓으로 주고받는다', async () => {
    const boot = await bootApp();
    app = boot.app;
    const room = `${(Date.now() % 100000) + 1}`;
    expect(await seedAnnouncement(boot.port, room, ['31', '32'])).toBe(201);
    const a = connectUser(boot.port, '31', room);
    const b = connectUser(boot.port, '32', room);
    clients = [a, b];
    await Promise.all([connected(a), connected(b)]);
    const since = Date.now();
    a.socket.emit('ready-state', { isReady: true });
    b.socket.emit('ready-state', { isReady: true });
    const changed = await a.waitFor<{
      stage: string;
      stageSeq: number;
      deadlineAt: number;
      serverNow: number;
    }>('stage-changed', (p) => p.stage === 'location', 9000, since);
    expect(changed.stageSeq).toBe(1);
    // 장소 후보 단계 기본 90초
    expect(changed.deadlineAt - changed.serverNow).toBeGreaterThan(80_000);
    expect(changed.deadlineAt - changed.serverNow).toBeLessThanOrEqual(90_000);

    a.socket.emit('extend-stage', { stageSeq: changed.stageSeq });
    const t = await b.waitFor<{ deadlineAt: number; message: string }>(
      'stage-timer',
      (p) => !!p.message,
    );
    expect(t.deadlineAt).toBe(changed.deadlineAt + 30_000);

    const s2 = Date.now();
    b.socket.emit('sync-room');
    const snap = await b.waitFor<{ stage: string; stageSeq: number }>(
      'stage-changed',
      () => true,
      3000,
      s2,
    );
    expect(snap).toEqual(
      expect.objectContaining({ stage: 'location', stageSeq: 1 }),
    );
  });
});
