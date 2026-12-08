import { MENU_PROFILE } from './menu-profile';
import { blockedByAllergy, tasteScore } from '../services/menu-candidates';

/**
 * menu-profile.ts 는 scripts/menu-profile.mjs 가 TimeToEat 메뉴 표로 만든다.
 * Spring 원본과 같은지는 PR CI 의 menu-profile job 이 확인한다(Spring 저장소를 받아 --check).
 * 여기서는 원본 없이도 확인할 수 있는 모양과 알레르기 동작을 본다.
 */
describe('메뉴 프로필 표', () => {
  const entries = Object.entries(MENU_PROFILE);
  const extras = entries.filter(([code]) => code.startsWith('9'));

  it('추천 AI 메뉴 405개와 새 식사 메뉴 76개가 있다', () => {
    // 수가 바뀌면 Spring 표가 바뀐 것이다. npm run menu:sync 로 다시 만들고 이 숫자를 고친다
    expect(entries.length - extras.length).toBe(405);
    expect(extras.length).toBe(76);
  });

  it('코드 모양이 맞다', () => {
    for (const [, p] of entries) {
      expect([0, 1]).toContain(p.m);
      p.c.forEach((c) => expect(c).toMatch(/^90010\d{3}$/));
      p.a.forEach((a) => expect(a).toMatch(/^90020\d{3}$/));
      expect(new Set(p.a).size).toBe(p.a.length);
    }
  });

  it('새 메뉴는 모두 한 끼 식사이고 음식 종류가 있다', () => {
    for (const [, p] of extras) {
      expect(p.m).toBe(1);
      expect(p.c.length).toBeGreaterThan(0);
    }
  });

  it('Spring extra-meals.tsv 와 같은 값이다(표본)', () => {
    // 규동: 일식, 계란·생선
    expect(MENU_PROFILE['96010002']).toEqual({
      m: 1,
      c: ['90010003'],
      a: ['90020001', '90020006'],
    });
    // 마라탕: 싫어할 수 있는 재료(셋째 칸) 뒤에 알레르기 재료(다섯째 칸)를 붙인다
    expect(MENU_PROFILE['97010001'].a[0]).toBe('90020009');
  });
});

describe('새 메뉴 알레르기 거르기', () => {
  const gyudon = { code: '96010002', label: '규동' };

  it('알레르기가 있어도 재료가 겹치지 않으면 올린다', () => {
    // 전에는 표에 없어서 알레르기를 등록한 사람이 하나만 있어도 빠졌다
    expect(blockedByAllergy(gyudon, [{ allergies: ['90020007'] }])).toBe(false);
  });

  it('재료가 겹치면 뺀다', () => {
    expect(blockedByAllergy(gyudon, [{ allergies: ['90020001'] }])).toBe(true);
  });

  it('표에 없는 메뉴는 전처럼 알레르기 등록 회원에게 올리지 않는다', () => {
    expect(
      blockedByAllergy({ code: '92010017', label: '아메리카노' }, [
        { allergies: ['90020007'] },
      ]),
    ).toBe(true);
  });

  it('좋아하는 음식 종류 점수에 새 메뉴도 들어간다', () => {
    expect(tasteScore('96010002', [{ likes: ['90010003'] }], '규동')).toBe(1);
  });
});
