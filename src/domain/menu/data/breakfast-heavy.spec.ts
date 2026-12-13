import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BREAKFAST_HEAVY,
  heavyForBreakfast,
  isBreakfastAt,
  parseMeetingMs,
} from './breakfast-heavy';
import { profileOf } from '../services/menu-candidates';

// test/fixtures/timetoeat-menu/breakfast-heavy.tsv 는 Spring resources/menu/breakfast-heavy.tsv 를 그대로 복사한 것이다
const FIXTURE = join(
  __dirname,
  '../../../../test/fixtures/timetoeat-menu/breakfast-heavy.tsv',
);

describe('아침에 뒤로 보내는 무거운 메뉴(breakfast-heavy)', () => {
  it('Spring breakfast-heavy.tsv 복사본과 같다', () => {
    const codes = readFileSync(FIXTURE, 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) => l.split('\t')[0].trim());
    expect(BREAKFAST_HEAVY).toEqual(codes);
  });

  it('표의 코드는 모두 식사 메뉴다', () => {
    for (const code of BREAKFAST_HEAVY) expect(profileOf(code)?.m).toBe(1);
  });

  it('같은 음식 묶음도 무겁고, 아침에 흔한 메뉴는 아니다', () => {
    expect(heavyForBreakfast('05012003')).toBe(true); // 수육(보쌈과 같은 음식)
    for (const light of ['01015018', '01016020', '03011008', '91010005'])
      expect(heavyForBreakfast(light)).toBe(false);
  });

  it('아침은 한국 시각 5시부터 10시 전까지', () => {
    expect(isBreakfastAt(Date.parse('2026-12-12T04:59:00+09:00'))).toBe(false);
    expect(isBreakfastAt(Date.parse('2026-12-12T05:00:00+09:00'))).toBe(true);
    expect(isBreakfastAt(Date.parse('2026-12-12T09:59:00+09:00'))).toBe(true);
    expect(isBreakfastAt(Date.parse('2026-12-12T10:00:00+09:00'))).toBe(false);
    expect(isBreakfastAt(Number.NaN)).toBe(false);
  });

  it('시간대 없는 약속 시각은 한국 시각, 시간대가 있으면 그대로 읽는다', () => {
    const kst = Date.parse('2026-12-13T08:00:00+09:00');
    expect(parseMeetingMs('2026-12-13T08:00')).toBe(kst);
    expect(parseMeetingMs('2026-12-13T08:00:00')).toBe(kst);
    expect(parseMeetingMs('2026-12-13T08:00:00+09:00')).toBe(kst);
    expect(parseMeetingMs('2026-12-12T23:00:00Z')).toBe(kst);
    expect(parseMeetingMs(undefined)).toBeNaN();
    expect(parseMeetingMs('아무 글자')).toBeNaN();
  });
});
