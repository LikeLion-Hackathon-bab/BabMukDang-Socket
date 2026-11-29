import {
  dropPastPart,
  hasPastRange,
  pastCutoffMinutes,
  rangeStartMinutes,
} from './past-time';

/** 초대방 시간 고르기: 확정 날짜가 오늘(한국 날짜)이면 지난 시각을 막는다(F62) */
describe('past-time', () => {
  // 2026-11-29 13:10:00 KST = 04:10:00Z
  const at = (iso: string) => Date.parse(iso);
  const now = at('2026-11-29T04:10:00Z');

  it('오늘이면 지금 시각(분), 내일 이후·날짜 없음이면 막지 않음, 어제 이전이면 전부 지남', () => {
    expect(pastCutoffMinutes('26. 11. 29', now)).toBe(13 * 60 + 10);
    expect(pastCutoffMinutes('2026-11-29', now)).toBe(13 * 60 + 10);
    expect(pastCutoffMinutes('26. 11. 30', now)).toBe(-Infinity);
    expect(pastCutoffMinutes('', now)).toBe(-Infinity);
    expect(pastCutoffMinutes(undefined, now)).toBe(-Infinity);
    expect(pastCutoffMinutes('26. 11. 28', now)).toBe(Infinity);
  });

  it('날짜는 한국 날짜로 본다: UTC 로는 전날 밤이어도 KST 로 오늘', () => {
    // 2026-11-28 23:30Z = 2026-11-29 08:30 KST
    expect(pastCutoffMinutes('26. 11. 29', at('2026-11-28T23:30:00Z'))).toBe(
      8 * 60 + 30,
    );
    expect(pastCutoffMinutes('26. 11. 28', at('2026-11-28T23:30:00Z'))).toBe(
      Infinity,
    );
  });

  it('경계: 지금이 정확히 13:00:00 이면 13:00 시작 칸은 지난 것, 12:59:59 이면 아님', () => {
    const c1300 = pastCutoffMinutes('26. 11. 29', at('2026-11-29T04:00:00Z'));
    expect(hasPastRange(['13:00–13:30'], c1300)).toBe(true);
    expect(hasPastRange(['13:30–14:00'], c1300)).toBe(false);
    const c1259 = pastCutoffMinutes('26. 11. 29', at('2026-11-29T03:59:59Z'));
    expect(hasPastRange(['13:00–13:30'], c1259)).toBe(false);
  });

  it('여러 구간 중 하나라도 지난 칸에서 시작하면 지난 것', () => {
    const c = 13 * 60 + 10;
    expect(hasPastRange(['15:00–16:00', '12:30–14:00'], c)).toBe(true);
    expect(hasPastRange(['13:30–14:00', '18:00–19:00'], c)).toBe(false);
    expect(hasPastRange([], c)).toBe(false);
    expect(hasPastRange(['09:00–10:00'], -Infinity)).toBe(false);
    expect(hasPastRange(['23:30–24:00'], Infinity)).toBe(true);
  });

  it('시작 시각 읽기', () => {
    expect(rangeStartMinutes('09:30–10:00')).toBe(570);
    expect(rangeStartMinutes('9:30-10:00')).toBe(570);
    expect(rangeStartMinutes('nope')).toBeNull();
  });

  it('공통 구간에서 지난 부분을 다음 30분 칸부터 잘라 냄', () => {
    const c = 13 * 60 + 10;
    expect(
      dropPastPart(
        [
          [11 * 60, 12 * 60],
          [12 * 60 + 30, 14 * 60],
          [15 * 60, 16 * 60],
        ],
        c,
      ),
    ).toEqual([
      [13 * 60 + 30, 14 * 60],
      [15 * 60, 16 * 60],
    ]);
    // 13:00:00 정각이면 13:00 칸도 빠진다
    expect(dropPastPart([[13 * 60, 14 * 60]], 13 * 60)).toEqual([
      [13 * 60 + 30, 14 * 60],
    ]);
    expect(dropPastPart([[13 * 60, 13 * 60 + 30]], 13 * 60)).toEqual([]);
    expect(dropPastPart([[9 * 60, 10 * 60]], -Infinity)).toEqual([
      [9 * 60, 10 * 60],
    ]);
    expect(dropPastPart([[9 * 60, 10 * 60]], Infinity)).toEqual([]);
  });
});
