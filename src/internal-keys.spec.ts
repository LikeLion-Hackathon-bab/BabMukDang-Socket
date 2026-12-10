import type { ExecutionContext } from '@nestjs/common';
import {
  keyMatches,
  socketToSpringKey,
  springToSocketKeys,
} from './internal-keys';
import { RoomKeyGuard } from './room-key.guard';

// RX-6: 서버 간 키를 방향별로 나누고, 새 값이 없으면 ROOM_RESULT_KEY 로 대신 쓴다.
describe('서버 간 키 방향별 나누기', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it('결과 저장 키: 방향별 키가 먼저, 없거나 비면 ROOM_RESULT_KEY', () => {
    expect(
      socketToSpringKey({
        SOCKET_TO_SPRING_KEY: 'new',
        ROOM_RESULT_KEY: 'old',
      }),
    ).toBe('new');
    expect(socketToSpringKey({ ROOM_RESULT_KEY: 'old' })).toBe('old');
    expect(
      socketToSpringKey({ SOCKET_TO_SPRING_KEY: ' ', ROOM_RESULT_KEY: 'old' }),
    ).toBe('old');
    expect(socketToSpringKey({})).toBeUndefined();
  });

  it('받는 키: SPRING_TO_SOCKET_KEY 와 남아 있는 ROOM_RESULT_KEY', () => {
    expect(
      springToSocketKeys({
        SPRING_TO_SOCKET_KEY: 'new',
        ROOM_RESULT_KEY: 'old',
      }),
    ).toEqual(['new', 'old']);
    expect(springToSocketKeys({ SPRING_TO_SOCKET_KEY: 'new' })).toEqual([
      'new',
    ]);
    expect(springToSocketKeys({ ROOM_RESULT_KEY: 'old' })).toEqual(['old']);
    expect(springToSocketKeys({ SPRING_TO_SOCKET_KEY: '' })).toEqual([]);
  });

  it('비교는 값 전체가 같을 때만, 빈 값·빈 후보는 거절', () => {
    expect(keyMatches('new', ['new'])).toBe(true);
    expect(keyMatches('old', ['new', 'old'])).toBe(true);
    expect(keyMatches('ne', ['new'])).toBe(false);
    expect(keyMatches('new-longer', ['new'])).toBe(false);
    expect(keyMatches('', ['new'])).toBe(false);
    expect(keyMatches(undefined, ['new'])).toBe(false);
    expect(keyMatches('x', [])).toBe(false);
  });

  const guard = new RoomKeyGuard();
  const call = (key?: string) =>
    guard.canActivate({
      switchToHttp: () => ({
        getRequest: () => ({
          get: (h: string) => (h === 'X-Room-Key' ? key : undefined),
        }),
      }),
    } as unknown as ExecutionContext);

  it('가드: 새 키만 있으면 새 키만, 반대 방향 키는 거절', () => {
    process.env.SPRING_TO_SOCKET_KEY = 'spring-to-socket';
    process.env.SOCKET_TO_SPRING_KEY = 'socket-to-spring';
    delete process.env.ROOM_RESULT_KEY;
    expect(call('spring-to-socket')).toBe(true);
    expect(call('socket-to-spring')).toBe(false);
    expect(call(undefined)).toBe(false);
  });

  it('가드: 새 값이 없으면 ROOM_RESULT_KEY, 옮기는 동안은 둘 다', () => {
    delete process.env.SPRING_TO_SOCKET_KEY;
    process.env.ROOM_RESULT_KEY = 'old';
    expect(call('old')).toBe(true);
    process.env.SPRING_TO_SOCKET_KEY = 'spring-to-socket';
    expect(call('old')).toBe(true);
    expect(call('spring-to-socket')).toBe(true);
    expect(call('wrong')).toBe(false);
  });

  it('가드: 키가 하나도 없으면 모두 거절', () => {
    delete process.env.SPRING_TO_SOCKET_KEY;
    delete process.env.ROOM_RESULT_KEY;
    expect(call('')).toBe(false);
    expect(call('anything')).toBe(false);
  });
});
