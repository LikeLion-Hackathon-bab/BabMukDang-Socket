import type { Socket } from 'socket.io';
import {
  CONNECTION_REPLACED_EVENT,
  RATE_LIMITED_MESSAGE,
  TokenBucket,
  WS_RATE_LIMIT,
  WsRateLimiter,
  type WsRateLimitConfig,
} from './ws-rate-limit';

type Mw = (packet: unknown[], next: (err?: Error) => void) => void;

/** socket.use·on·emit·disconnect 만 흉내 낸다 */
function fakeSocket(id: string, userId = 'u1') {
  const mws: Mw[] = [];
  const handlers: Record<string, () => void> = {};
  const emit = jest.fn();
  const disconnect = jest.fn(() => handlers.disconnect?.());
  const socket = {
    id,
    data: { userId },
    use: (fn: Mw) => mws.push(fn),
    on: (ev: string, fn: () => void) => (handlers[ev] = fn),
    emit,
    disconnect,
  };
  const passed: unknown[][] = [];
  /** 이벤트 하나를 보낸다. 미들웨어가 next() 를 부르면 passed 에 남는다 */
  const send = (event: string, payload: unknown = {}) => {
    const packet = [event, payload];
    mws[0](packet, (err) => {
      if (!err) passed.push(packet);
    });
  };
  const sendPacket = (packet: unknown[]) =>
    mws[0](packet, (err) => {
      if (!err) passed.push(packet);
    });
  return {
    socket: socket as unknown as Socket,
    emit,
    disconnect,
    send,
    sendPacket,
    passed,
  };
}

describe('TokenBucket', () => {
  it('가득 찬 채로 시작하고 초당 perSecond 개씩 다시 찬다', () => {
    const b = new TokenBucket({ capacity: 2, perSecond: 10 }, 0);
    expect(b.waitMs(0)).toBe(0);
    b.take();
    b.take();
    expect(b.waitMs(0)).toBe(100);
    expect(b.waitMs(50)).toBe(50);
    expect(b.waitMs(100)).toBe(0);
  });
});

describe('WsRateLimiter', () => {
  // 가짜 타이머가 Date.now 도 함께 움직인다
  const clock = () => Date.now();
  const tick = (ms: number) => jest.advanceTimersByTime(ms);
  const logger = { warn: jest.fn() };
  const make = (cfg: Partial<WsRateLimitConfig> = {}) =>
    new WsRateLimiter({ ...WS_RATE_LIMIT, ...cfg }, clock);

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_000_000 });
    logger.warn.mockClear();
  });
  afterEach(() => jest.useRealTimers());

  it('한 번에 20개까지 받고 나머지는 버리며 action-rejected 를 한 번만 보낸다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'location-vote', logger);
    for (let i = 0; i < 30; i++) s.send('vote-location', { candidateId: 'c' });
    expect(s.passed).toHaveLength(20);
    expect(s.emit).toHaveBeenCalledTimes(1);
    expect(s.emit).toHaveBeenCalledWith('action-rejected', {
      reason: 'rate-limited',
      event: 'vote-location',
      stage: 'location-vote',
      message: RATE_LIMITED_MESSAGE,
    });
    // warn 은 처음 한 번만(10초에 한 번)
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(s.disconnect).not.toHaveBeenCalled();
  });

  it('1초 지나면 10개를 더 받는다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'menu', logger);
    for (let i = 0; i < 20; i++) s.send('pick-menu');
    tick(1000);
    for (let i = 0; i < 15; i++) s.send('pick-menu');
    expect(s.passed).toHaveLength(30);
  });

  it('사람이 누르는 속도(초당 5번)는 오래 보내도 막지 않는다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'menu', logger);
    for (let i = 0; i < 300; i++) {
      s.send('pick-menu');
      tick(200);
    }
    expect(s.passed).toHaveLength(300);
    expect(s.emit).not.toHaveBeenCalled();
  });

  it('채팅은 사용자마다 한 번에 10개, 그 뒤 초당 1개', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'waiting', logger);
    for (let i = 0; i < 15; i++) s.send('chat-message', { text: 'ㅋ' });
    expect(s.passed).toHaveLength(10);
    tick(1000);
    s.send('chat-message', { text: 'ㅋ' });
    s.send('chat-message', { text: 'ㅋ' });
    expect(s.passed).toHaveLength(11);
    // 채팅이 막혀도 다른 이벤트는 받는다
    s.send('ready-state', { isReady: true });
    expect(s.passed).toHaveLength(12);
  });

  it('버린 채팅이 ack 콜백을 넘겼으면 rate-limited 로 바로 답한다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'waiting', logger);
    const acks: unknown[] = [];
    for (let i = 0; i < 11; i++) {
      const packet = [
        'chat-message',
        { text: 'ㅋ' },
        (r: unknown) => acks.push(r),
      ];
      s.sendPacket(packet);
    }
    expect(s.passed).toHaveLength(10);
    expect(acks).toEqual([
      { ok: false, reason: 'rate-limited', message: RATE_LIMITED_MESSAGE },
    ]);
  });

  it('같은 사용자의 탭 두 개는 채팅 버킷을 함께 쓴다', () => {
    const limiter = make();
    const a = fakeSocket('a', 'u1');
    const b = fakeSocket('b', 'u1');
    limiter.attach(a.socket, () => 'waiting', logger);
    limiter.attach(b.socket, () => 'waiting', logger);
    for (let i = 0; i < 6; i++) a.send('chat-message', { text: 'a' });
    for (let i = 0; i < 6; i++) b.send('chat-message', { text: 'b' });
    expect(a.passed.length + b.passed.length).toBe(10);
  });

  it('다른 사용자는 서로 영향이 없다', () => {
    const limiter = make();
    const a = fakeSocket('a', 'u1');
    const b = fakeSocket('b', 'u2');
    limiter.attach(a.socket, () => 'waiting', logger);
    limiter.attach(b.socket, () => 'waiting', logger);
    for (let i = 0; i < 30; i++) a.send('pick-menu');
    for (let i = 0; i < 30; i++) b.send('pick-menu');
    expect(a.passed).toHaveLength(20);
    expect(b.passed).toHaveLength(20);
  });

  it('pick-times 는 버리지 않고 마지막 값만 늦게 처리한다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'time', logger);
    for (let i = 0; i < 25; i++) s.send('pick-times', { times: [`${i}`] });
    // 20개는 바로, 21–24번째는 더 새 값에 밀려 버려지고 25번째만 기다린다
    expect(s.passed).toHaveLength(20);
    tick(100);
    expect(s.passed).toHaveLength(21);
    expect(s.passed[20]).toEqual(['pick-times', { times: ['24'] }]);
    expect(s.emit).not.toHaveBeenCalled();
  });

  it('한도를 다 쓴 뒤 누른 준비 버튼도 버리지 않고 조금 늦게 처리한다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'time', logger);
    for (let i = 0; i < 20; i++) s.send('pick-times', { times: [`${i}`] });
    s.send('ready-state', { isReady: true });
    expect(s.passed).toHaveLength(20);
    tick(100);
    expect(s.passed).toHaveLength(21);
    expect(s.passed[20]).toEqual(['ready-state', { isReady: true }]);
    expect(s.emit).not.toHaveBeenCalled();
  });

  it('pick-times 를 기다리는 중 연결이 끊기면 처리하지 않는다', () => {
    const limiter = make({ socket: { capacity: 1, perSecond: 1 } });
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'time', logger);
    s.send('pick-times', { times: ['a'] });
    s.send('pick-times', { times: ['b'] });
    s.disconnect();
    tick(2000);
    expect(s.passed).toHaveLength(1);
  });

  it('10초 안에 300개 넘게 버려지면 연결을 끊는다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'menu', logger);
    for (let i = 0; i < 20 + 300; i++) s.send('pick-menu');
    expect(s.disconnect).not.toHaveBeenCalled();
    s.send('pick-menu');
    expect(s.disconnect).toHaveBeenCalledWith(true);
  });

  it('pick-times 를 초당 50번 10초 보내도 끊지 않는다(밀린 값은 버린 수에 넣지 않는다)', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'time', logger);
    for (let i = 0; i < 500; i++) {
      s.send('pick-times', { times: [`${i}`] });
      tick(20);
    }
    tick(1000);
    expect(s.disconnect).not.toHaveBeenCalled();
    expect(s.passed.at(-1)).toEqual(['pick-times', { times: ['499'] }]);
    expect(s.emit).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('밀린 값이 10초 안에 3000개를 넘으면 끊는다', () => {
    const limiter = make();
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'time', logger);
    // 20개는 바로 받고, 21번째가 기다린다. 그 뒤로 온 것마다 앞의 값을 밀어낸다
    for (let i = 0; i < 21 + 3000; i++) s.send('pick-times', { times: [] });
    expect(s.disconnect).not.toHaveBeenCalled();
    s.send('pick-times', { times: [] });
    expect(s.disconnect).toHaveBeenCalledWith(true);
  });

  it('기본 시계는 벽시계가 아니라 performance.now 다', () => {
    const limiter = new WsRateLimiter();
    const spy = jest.spyOn(performance, 'now');
    const s = fakeSocket('s1');
    limiter.attach(s.socket, () => 'menu', logger);
    s.send('pick-menu');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('안 쓰는 사용자 버킷은 1분 뒤 지운다', () => {
    const limiter = make();
    const a = fakeSocket('a', 'u1');
    limiter.attach(a.socket, () => 'menu', logger);
    a.send('pick-menu');
    expect(limiter.trackedUsers).toBe(1);
    tick(61_000);
    const b = fakeSocket('b', 'u2');
    limiter.attach(b.socket, () => 'menu', logger);
    b.send('pick-menu');
    expect(limiter.trackedUsers).toBe(1);
  });
  describe('연결 제한', () => {
    it('새 연결은 10번까지 바로 받고, 그 뒤로는 2초에 1번 받는다', () => {
      const limiter = make();
      for (let i = 0; i < 10; i++)
        expect(limiter.admitConnect('u1', logger)).toBe(0);
      expect(limiter.admitConnect('u1', logger)).toBe(2000);
      expect(limiter.admitConnect('u1', logger)).toBe(2000);
      // 다른 사용자는 따로 센다
      expect(limiter.admitConnect('u2', logger)).toBe(0);
      tick(2000);
      expect(limiter.admitConnect('u1', logger)).toBe(0);
      expect(limiter.admitConnect('u1', logger)).toBeGreaterThan(0);
      // 거절 로그는 10초에 한 번
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('1초 넘게 기다렸다 다시 붙는 화면은 오래 반복해도 막지 않는다', () => {
      const limiter = make();
      for (let i = 0; i < 100; i++) {
        expect(limiter.admitConnect('u1')).toBe(0);
        tick(2000);
      }
    });

    it('동시 연결이 5개를 넘으면 가장 오래된 소켓을 끊는다', () => {
      const limiter = make();
      const ss = Array.from({ length: 6 }, (_, i) => fakeSocket(`s${i}`));
      ss.forEach((s) => limiter.trackConnection(s.socket, 'u1', logger));
      expect(ss[0].disconnect).toHaveBeenCalledWith(true);
      // 끊기 전에 까닭을 보낸다. 화면은 이걸 받으면 다시 붙지 않는다
      expect(ss[0].emit).toHaveBeenCalledWith(
        CONNECTION_REPLACED_EVENT,
        expect.objectContaining({ reason: 'too-many-sockets' }),
      );
      expect(ss[0].emit.mock.invocationCallOrder[0]).toBeLessThan(
        ss[0].disconnect.mock.invocationCallOrder[0],
      );
      expect(ss.slice(1).some((s) => s.emit.mock.calls.length)).toBe(false);
      expect(ss.slice(1).some((s) => s.disconnect.mock.calls.length)).toBe(
        false,
      );
      expect(limiter.openSockets('u1')).toBe(5);
      // 하나가 끊기면 수가 줄고, 다음 연결은 아무도 끊지 않는다
      ss[3].socket.disconnect(true);
      expect(limiter.openSockets('u1')).toBe(4);
      const next = fakeSocket('s6');
      limiter.trackConnection(next.socket, 'u1', logger);
      expect(limiter.openSockets('u1')).toBe(5);
      expect(ss[1].disconnect).not.toHaveBeenCalled();
    });

    it('다 끊기면 사용자 항목을 지운다', () => {
      const limiter = make();
      const s = fakeSocket('s1');
      limiter.trackConnection(s.socket, 'u1');
      s.socket.disconnect(true);
      expect(limiter.openSockets('u1')).toBe(0);
    });
  });
});
