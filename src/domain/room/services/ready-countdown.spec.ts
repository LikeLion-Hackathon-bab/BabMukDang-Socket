import {
  DEFAULT_READY_COUNTDOWN_MS,
  READY_COUNTDOWN_MS,
  readyCountdownMs,
} from './room.service';

describe('준비 카운트다운 길이', () => {
  it('운영(NODE_ENV 가 test 가 아님)은 환경 변수가 있어도 기본 2초', () => {
    expect(DEFAULT_READY_COUNTDOWN_MS).toBe(2000);
    expect(
      readyCountdownMs({
        NODE_ENV: 'production',
        ROOM_READY_COUNTDOWN_MS: '100',
      }),
    ).toBe(2000);
    expect(readyCountdownMs({ ROOM_READY_COUNTDOWN_MS: '100' })).toBe(2000);
  });

  it('시험에서는 환경 변수로 줄인다. 잘못된 값이면 기본값', () => {
    const t = (v?: string) =>
      readyCountdownMs({ NODE_ENV: 'test', ROOM_READY_COUNTDOWN_MS: v });
    expect(t('300')).toBe(300);
    expect(t(undefined)).toBe(2000);
    expect(t('')).toBe(2000);
    expect(t('abc')).toBe(2000);
    expect(t('-1')).toBe(2000);
    expect(t('0')).toBe(2000);
    expect(t('1.5')).toBe(2000);
  });

  it('jest 설정(test/jest-setup.ts)이 넣은 값을 쓴다', () => {
    expect(READY_COUNTDOWN_MS).toBe(
      Number(process.env.ROOM_READY_COUNTDOWN_MS),
    );
  });
});
