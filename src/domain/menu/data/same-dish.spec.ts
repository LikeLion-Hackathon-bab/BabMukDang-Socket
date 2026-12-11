import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SAME_DISH, dishOf, sameDish } from './same-dish';
import { profileOf } from '../services/menu-candidates';

// test/fixtures/timetoeat-menu/same-dish.tsv 는 Spring resources/menu/same-dish.tsv 를 그대로 복사한 것이다
const FIXTURE = join(
  __dirname,
  '../../../../test/fixtures/timetoeat-menu/same-dish.tsv',
);

describe('같은 음식 묶음(same-dish)', () => {
  it('Spring same-dish.tsv 복사본과 같다', () => {
    const groups = readFileSync(FIXTURE, 'utf8')
      .split('\n')
      .filter((l) => l.trim() && !l.startsWith('#'))
      .map((l) =>
        l
          .split('\t')[0]
          .split(',')
          .map((c) => c.trim()),
      );
    expect(SAME_DISH).toEqual(groups);
  });

  it('묶음의 코드는 모두 식사 메뉴다', () => {
    for (const code of SAME_DISH.flat()) expect(profileOf(code)?.m).toBe(1);
  });

  it('같은 음식은 같은 값, 묶음이 없으면 자기 하나', () => {
    expect(dishOf('04013003')).toBe(dishOf('04012004'));
    expect(sameDish('96010013')).toEqual(['02011012', '96010013']);
    expect(sameDish('02011029')).toEqual(['02011029']);
  });
});
