import { JwtService } from '@nestjs/jwt';
import { verifyToken } from './utils';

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
