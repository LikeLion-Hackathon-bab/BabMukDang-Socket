import { MemberStatusChecker } from './member-status';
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
