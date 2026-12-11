import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTRA_MENU_PROFILE } from './extra-menu-profile';
import { MENU_PROFILE } from './menu-profile';

// test/fixtures/timetoeat-menu/extra-meals.tsv 는 Spring 파일을 그대로 복사한 것이다(scripts/sync-extra-meals.mjs).
// 여기서는 생성 스크립트와 따로 읽어, 생성 파일이 복사본과 같은지 본다.
const FIXTURE = join(
  __dirname,
  '../../../../test/fixtures/timetoeat-menu/extra-meals.tsv',
);

function parseSpringExtras() {
  const codes = (cell: string) =>
    cell.trim() ? cell.trim().split(/\s*,\s*/) : [];
  const out: Record<
    string,
    { m: 1; c: string[]; a: string[]; allergyKnown: boolean; label: string }
  > = {};
  for (const line of readFileSync(FIXTURE, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const f = line.split('\t');
    const known = f.length >= 5 && f[4].trim() !== '';
    const a = codes(f[2]);
    if (known && f[4].trim() !== '-')
      for (const c of codes(f[4])) if (!a.includes(c)) a.push(c);
    out[f[0].trim()] = {
      m: 1,
      c: codes(f[1]),
      a,
      allergyKnown: known,
      label: f[3].trim(),
    };
  }
  return out;
}

describe('새 메뉴 프로필(EXTRA_MENU_PROFILE)', () => {
  it('Spring extra-meals.tsv 복사본과 같다', () => {
    const spring = parseSpringExtras();
    expect(Object.keys(spring).length).toBeGreaterThan(0);
    expect(EXTRA_MENU_PROFILE).toEqual(spring);
  });

  it('9로 시작하는 코드만 있고 추천 AI 메뉴 표와 겹치지 않는다', () => {
    for (const code of Object.keys(EXTRA_MENU_PROFILE)) {
      expect(code).toMatch(/^9\d{7}$/);
      expect(MENU_PROFILE[code]).toBeUndefined();
    }
  });

  it('재료 코드는 온보딩 재료 묶음(90020001~90020012)만 쓴다', () => {
    const bad = Object.entries(EXTRA_MENU_PROFILE).filter(([, p]) =>
      p.a.some((a) => !/^900200(0[1-9]|1[0-2])$/.test(a)),
    );
    expect(bad).toEqual([]);
  });
});
