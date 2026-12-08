import { MENU_PROFILE } from './menu-profile';

/**
 * menu-profile.ts 는 scripts/menu-profile.mjs 가 TimeToEat menu-profile.json 으로 만든다.
 * Spring 원본과 같은지는 PR CI 의 menu-profile job 이 확인한다(Spring 저장소를 받아 --check).
 * 여기서는 원본 없이도 확인할 수 있는 모양을 본다. 새 메뉴(9로 시작)는 extra-menu-profile.spec.ts 가 본다.
 */
describe('추천 AI 메뉴 프로필 표', () => {
  const entries = Object.entries(MENU_PROFILE);

  it('추천 AI 메뉴 405개가 있고 새 메뉴 코드는 없다', () => {
    // 수가 바뀌면 Spring 표가 바뀐 것이다. npm run menu:sync 로 다시 만들고 이 숫자를 고친다
    expect(entries.length).toBe(405);
    expect(entries.filter(([code]) => code.startsWith('9'))).toEqual([]);
  });

  it('코드 모양이 맞다', () => {
    for (const [, p] of entries) {
      expect([0, 1]).toContain(p.m);
      p.c.forEach((c) => expect(c).toMatch(/^90010\d{3}$/));
      p.a.forEach((a) => expect(a).toMatch(/^90020\d{3}$/));
      expect(new Set(p.a).size).toBe(p.a.length);
    }
  });
});
