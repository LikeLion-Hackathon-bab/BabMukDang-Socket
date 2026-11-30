import { JwtService } from '@nestjs/jwt';
import { EventEmitter } from 'events';
import { closeWhenTokenExpires, verifyToken } from './utils';

describe('verifyToken (재리뷰 R2-4)', () => {
  const secret = 'unit-secret';
  const jwt = new JwtService({ secret });
  beforeAll(() => {
    process.env.JWT_SECRET = secret;
  });

  it('만료가 있는 access 토큰은 통과한다', () => {
    const t = jwt.sign({ sub: '7', role: 'ROLE_MEMBER' }, { expiresIn: '1h' });
    expect(verifyToken(t, jwt).sub).toBe('7');
  });
  it('refresh 토큰은 거부한다', () => {
    const t = jwt.sign({ sub: '7', typ: 'refresh' }, { expiresIn: '1h' });
    expect(() => verifyToken(t, jwt)).toThrow();
  });
  it('typ 가 붙은 다른 종류 토큰과 sub 없는 토큰은 거부한다', () => {
    const other = jwt.sign({ sub: '7', typ: 'invite' }, { expiresIn: '1h' });
    expect(() => verifyToken(other, jwt)).toThrow();
    const noSub = jwt.sign({ role: 'ROLE_MEMBER' }, { expiresIn: '1h' });
    expect(() => verifyToken(noSub, jwt)).toThrow();
  });
  it('exp 없는 토큰은 거부한다', () => {
    const t = jwt.sign({ sub: '7' });
    expect(() => verifyToken(t, jwt)).toThrow();
  });
  it('다른 키·만료된 토큰은 거부한다', () => {
    const other = new JwtService({ secret: 'other' }).sign(
      { sub: '7' },
      { expiresIn: '1h' },
    );
    expect(() => verifyToken(other, jwt)).toThrow();
    const expired = jwt.sign({ sub: '7' }, { expiresIn: -10 });
    expect(() => verifyToken(expired, jwt)).toThrow();
  });
});

describe('closeWhenTokenExpires', () => {
  const fakeSocket = () => {
    const conn = Object.assign(new EventEmitter(), { close: jest.fn() });
    return { conn } as never as Parameters<typeof closeWhenTokenExpires>[0] & {
      conn: EventEmitter & { close: jest.Mock };
    };
  };
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('만료 시각이 되면 연결을 닫는다', () => {
    const s = fakeSocket();
    closeWhenTokenExpires(s, 1_000, 990_000);
    jest.advanceTimersByTime(9_999);
    expect(s.conn.close.mock.calls).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(s.conn.close.mock.calls).toHaveLength(1);
  });
  it('연결이 먼저 끊기면 닫지 않는다', () => {
    const s = fakeSocket();
    closeWhenTokenExpires(s, 1_000, 990_000);
    s.conn.emit('close');
    jest.advanceTimersByTime(20_000);
    expect(s.conn.close.mock.calls).toHaveLength(0);
  });
  it('이미 만료됐으면 바로 닫는다', () => {
    const s = fakeSocket();
    closeWhenTokenExpires(s, 1_000, 2_000_000);
    jest.advanceTimersByTime(0);
    expect(s.conn.close.mock.calls).toHaveLength(1);
  });
});
