import { MemberStatusChecker, UNKNOWN_TTL_MS } from './member-status';
import { watchMemberStatus } from 'src/namespace/utils';
import { EventEmitter } from 'events';

describe('MemberStatusChecker', () => {
  const prev = process.env.SPRING_API_SERVER;
  beforeEach(() => {
    process.env.SPRING_API_SERVER = 'http://spring.test/api/v1';
    delete process.env.MEMBER_STATUS_CHECK;
  });
  afterAll(() => {
    process.env.SPRING_API_SERVER = prev;
  });
  const reply = (status: number, body = '') =>
    jest.fn(() =>
      Promise.resolve({ status, text: () => Promise.resolve(body) }),
    );

  it('Spring 이 받으면 active, 내 정보 경로에 토큰을 실어 보낸다', async () => {
    const f = reply(200, '{"code":"SUCCESS"}');
    const c = new MemberStatusChecker(30_000, 1000, f);
    expect(await c.check('t1')).toBe('active');
    expect(f).toHaveBeenCalledWith(
      'http://spring.test/api/v1/members/me/profile',
      expect.objectContaining({ headers: { Authorization: 'Bearer t1' } }),
    );
  });

  it.each([
    'MEMBER_SUSPENDED',
    'MEMBER_WITHDRAWN',
    'REQUEST_015',
    'REQUEST_010',
  ])('회원 상태 코드 %s 면 revoked', async (code) => {
    const c = new MemberStatusChecker(
      30_000,
      1000,
      reply(code === 'MEMBER_SUSPENDED' ? 403 : 401, JSON.stringify({ code })),
    );
    expect(await c.check('t')).toBe('revoked');
  });

  it('다른 401·403, 5xx, 네트워크 오류, 설정 없음은 막지 않는다(unknown)', async () => {
    expect(await new MemberStatusChecker(1, 1, reply(403)).check('t')).toBe(
      'unknown',
    );
    expect(
      await new MemberStatusChecker(
        1,
        1,
        reply(401, '{"code":"REQUEST_012"}'),
      ).check('t'),
    ).toBe('unknown');
    expect(await new MemberStatusChecker(1, 1, reply(503)).check('t')).toBe(
      'unknown',
    );
    const boom = jest.fn(() => Promise.reject(new Error('down')));
    expect(await new MemberStatusChecker(1, 1, boom).check('t')).toBe(
      'unknown',
    );
    delete process.env.SPRING_API_SERVER;
    const f = reply(200);
    expect(await new MemberStatusChecker(1, 1, f).check('t')).toBe('unknown');
    expect(f).not.toHaveBeenCalled();
  });

  it('같은 토큰은 기억한 동안 다시 묻지 않는다', async () => {
    let now = 0;
    const f = reply(200);
    const c = new MemberStatusChecker(30_000, 1000, f, () => now);
    await c.check('t');
    now = 29_999;
    await c.check('t');
    expect(f).toHaveBeenCalledTimes(1);
    now = 30_000;
    await c.check('t');
    expect(f).toHaveBeenCalledTimes(2);
  });
  it('같은 토큰을 동시에 물으면 Spring 에는 한 번만 묻는다', async () => {
    const pending: Array<() => void> = [];
    const f = jest.fn(
      () =>
        new Promise<{ status: number; text(): Promise<string> }>((r) =>
          pending.push(() =>
            r({ status: 200, text: () => Promise.resolve('') }),
          ),
        ),
    );
    const c = new MemberStatusChecker(30_000, 1000, f);
    const all = Promise.all(Array.from({ length: 10 }, () => c.check('t')));
    pending.splice(0).forEach((go) => go());
    expect(await all).toEqual(Array(10).fill('active'));
    expect(f).toHaveBeenCalledTimes(1);
    // 다른 토큰은 따로 묻는다
    const other = c.check('t2');
    expect(f).toHaveBeenCalledTimes(2);
    pending.splice(0).forEach((go) => go());
    await other;
  });

  it('unknown 은 5초 동안 기억한다(막지 않는 것은 그대로)', async () => {
    let now = 0;
    const f = reply(503);
    const c = new MemberStatusChecker(30_000, 1000, f, () => now);
    expect(await c.check('t')).toBe('unknown');
    now = UNKNOWN_TTL_MS - 1;
    expect(await c.check('t')).toBe('unknown');
    expect(f).toHaveBeenCalledTimes(1);
    now = UNKNOWN_TTL_MS;
    await c.check('t');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('시간 초과도 unknown 으로 기억한다', async () => {
    let now = 0;
    const boom = jest.fn(() => Promise.reject(new Error('timeout')));
    const c = new MemberStatusChecker(30_000, 1000, boom, () => now);
    await c.check('t');
    now = 1000;
    await c.check('t');
    expect(boom).toHaveBeenCalledTimes(1);
  });

  it('기억 시간은 묻기 시작한 때부터 센다(느린 답이 기억을 늘리지 않는다)', async () => {
    let now = 0;
    const f = jest.fn(() => {
      now += 1_900;
      return Promise.resolve({ status: 200, text: () => Promise.resolve('') });
    });
    const c = new MemberStatusChecker(30_000, 2000, f, () => now);
    expect(await c.check('t')).toBe('active');
    now = 30_000;
    await c.check('t');
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('가득 차면 가장 오래된 토큰 하나만 지운다', async () => {
    const f = reply(200);
    const c = new MemberStatusChecker(30_000, 1000, f);
    for (let i = 0; i < 10_000; i++) await c.check(`t${i}`);
    expect(c.size).toBe(10_000);
    await c.check('new');
    expect(c.size).toBe(10_000);
    f.mockClear();
    // 두 번째로 오래된 것은 남아 있고, 가장 오래된 것만 다시 묻는다
    await c.check('t1');
    expect(f).not.toHaveBeenCalled();
    await c.check('t0');
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('watchMemberStatus', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const fakeSocket = () =>
    Object.assign(new EventEmitter(), {
      handshake: { auth: { token: 't' } },
      connected: true,
      disconnect: jest.fn(),
    });

  it('붙어 있는 동안 정지되면 알리고 끊는다', async () => {
    const s = fakeSocket();
    const emit = jest.spyOn(s, 'emit');
    let result: 'active' | 'revoked' = 'active';
    watchMemberStatus(
      s as never,
      { check: () => Promise.resolve(result) },
      1000,
    );
    await jest.advanceTimersByTimeAsync(1000);
    expect(s.disconnect).not.toHaveBeenCalled();
    result = 'revoked';
    await jest.advanceTimersByTimeAsync(1000);
    expect(emit).toHaveBeenCalledWith('session-revoked', expect.any(Object));
    expect(s.disconnect).toHaveBeenCalledWith(true);
  });

  it('연결이 끊기면 더 묻지 않는다', async () => {
    const s = fakeSocket();
    const check = jest.fn(() => Promise.resolve('active' as const));
    watchMemberStatus(s as never, { check }, 1000);
    s.emit('disconnect');
    await jest.advanceTimersByTimeAsync(5000);
    expect(check).not.toHaveBeenCalled();
  });
});
