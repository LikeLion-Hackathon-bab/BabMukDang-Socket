#!/usr/bin/env node
/**
 * Socket 메뉴 표가 TimeToEat(Spring) 메뉴 표와 같은지 맞추고 확인한다.
 *
 * 원본은 TimeToEat 저장소의 두 파일이다.
 * - src/main/resources/menu/menu-profile.json : 추천 AI 메뉴 405개 프로필
 *   → src/domain/menu/data/menu-profile.ts 를 이 스크립트가 만든다
 * - src/main/resources/menu/extra-meals.tsv   : 추천 AI 가 모르는 새 식사 메뉴(9로 시작)
 *   → scripts/sync-extra-meals.mjs 가 test/fixtures/timetoeat-menu/extra-meals.tsv 로 복사하고
 *     src/domain/menu/data/extra-menu-profile.ts 를 만든다. 이 스크립트는 복사본이 원본과 같은지만 본다
 *     (생성 파일이 복사본과 같은지는 extra-menu-profile.spec.ts 가 본다)
 *
 *   npm run menu:sync -- <TimeToEat 경로>    menu-profile.ts 를 다시 쓴다
 *   npm run menu:check -- <TimeToEat 경로>   두 표 중 하나라도 다르면 실패(exit 1)
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/domain/menu/data/menu-profile.ts');
const EXTRA_FIXTURE = join(
  ROOT,
  'test/fixtures/timetoeat-menu/extra-meals.tsv',
);
const BREAKFAST_HEAVY_FIXTURE = join(
  ROOT,
  'test/fixtures/timetoeat-menu/breakfast-heavy.tsv',
);
const SAME_DISH_FIXTURE = join(
  ROOT,
  'test/fixtures/timetoeat-menu/same-dish.tsv',
);

export function render(base) {
  const list = (xs) => `[${xs.map((x) => `'${x}'`).join(', ')}]`;
  const rows = Object.keys(base)
    .sort()
    .map((k) => {
      const p = base[k];
      return `  '${k}': { m: ${p.m}, c: ${list(p.c)}, a: ${list(p.a)} },`;
    });
  return `/**
 * 메뉴 코드별 프로필. 추천 AI 메뉴 목록(405개) 기준. 새 메뉴(9로 시작)는 extra-menu-profile.ts 에 있다.
 * - m: 1 이면 밖에서 한 끼로 고를 만한 식사 메뉴. 0 이면 반찬·김치·떡·국 같은 곁들이(투표에 올리지 않는다)
 * - c: 음식 종류 코드(온보딩 취향 90010001 한식 … 90010009 카페/디저트)
 * - a: 들어 있을 수 있는 재료 묶음 코드(온보딩 알레르기·못 먹는 것 90020001 계란 … 90020012 특이 식감)
 *
 * 이 파일은 직접 고치지 않는다. scripts/menu-profile.mjs 가 TimeToEat 의
 * resources/menu/menu-profile.json 으로 만든다. Spring 표를 먼저 고치고
 * \`npm run menu:sync -- <TimeToEat 경로>\` 로 다시 만든다. PR CI 가 두 표가 같은지 확인한다.
 */
export interface MenuProfile {
  m: 0 | 1;
  c: string[];
  a: string[];
}

// prettier-ignore
export const MENU_PROFILE: Record<string, MenuProfile> = {
${rows.join('\n')}
};
`;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const spring = args.find((a) => !a.startsWith('--'));
  if (!spring) {
    console.error(
      '사용법: node scripts/menu-profile.mjs <TimeToEat 경로> [--check]',
    );
    process.exit(2);
  }
  const dir = join(spring, 'src/main/resources/menu');
  const base = JSON.parse(readFileSync(join(dir, 'menu-profile.json'), 'utf8'));
  const text = render(base);
  const count = Object.keys(base).length;
  if (!check) {
    writeFileSync(OUT, text);
    console.log(`menu-profile.ts 를 다시 만들었습니다 (${count}개)`);
    console.log(
      '새 메뉴 표는 node scripts/sync-extra-meals.mjs <TimeToEat 경로> 로 맞춥니다',
    );
    return;
  }
  let ok = true;
  if (readFileSync(OUT, 'utf8') !== text) {
    ok = false;
    console.error(
      'menu-profile.ts 가 TimeToEat menu-profile.json 과 다릅니다. npm run menu:sync -- <TimeToEat 경로> 로 다시 만드세요.',
    );
  }
  if (
    readFileSync(join(dir, 'extra-meals.tsv'), 'utf8') !==
    readFileSync(EXTRA_FIXTURE, 'utf8')
  ) {
    ok = false;
    console.error(
      'test/fixtures/timetoeat-menu/extra-meals.tsv 가 TimeToEat extra-meals.tsv 와 다릅니다. node scripts/sync-extra-meals.mjs <TimeToEat 경로> 로 다시 만드세요.',
    );
  }
  // 같은 음식 묶음 복사본(src/domain/menu/data/same-dish.ts 의 원본). Spring 에 아직 없으면 건너뛴다
  const sameDishSpring = join(dir, 'same-dish.tsv');
  if (existsSync(sameDishSpring)) {
    if (
      readFileSync(sameDishSpring, 'utf8') !==
      readFileSync(SAME_DISH_FIXTURE, 'utf8')
    ) {
      ok = false;
      console.error(
        'test/fixtures/timetoeat-menu/same-dish.tsv 가 TimeToEat same-dish.tsv 와 다릅니다. 복사하고 src/domain/menu/data/same-dish.ts 도 같게 고치세요.',
      );
    }
  } else {
    console.warn('TimeToEat 에 same-dish.tsv 가 아직 없어 비교를 건너뜁니다');
  }
  // 아침에 뒤로 보내는 메뉴 복사본(src/domain/menu/data/breakfast-heavy.ts 의 원본). Spring 에 아직 없으면 건너뛴다
  const heavySpring = join(dir, 'breakfast-heavy.tsv');
  if (existsSync(heavySpring)) {
    if (
      readFileSync(heavySpring, 'utf8') !==
      readFileSync(BREAKFAST_HEAVY_FIXTURE, 'utf8')
    ) {
      ok = false;
      console.error(
        'test/fixtures/timetoeat-menu/breakfast-heavy.tsv 가 TimeToEat breakfast-heavy.tsv 와 다릅니다. 복사하고 src/domain/menu/data/breakfast-heavy.ts 도 같게 고치세요.',
      );
    }
  } else {
    console.warn(
      'TimeToEat 에 breakfast-heavy.tsv 가 아직 없어 비교를 건너뜁니다',
    );
  }
  if (!ok) process.exit(1);
  console.log(
    `메뉴 표가 TimeToEat 과 같습니다 (추천 AI 메뉴 ${count}개, 새 메뉴 복사본 같음)`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main();
