#!/usr/bin/env node
/**
 * src/domain/menu/data/menu-profile.ts 를 TimeToEat(Spring) 메뉴 표에서 만든다.
 *
 * 원본은 TimeToEat 저장소의 두 파일이다.
 * - src/main/resources/menu/menu-profile.json : 추천 AI 메뉴 405개 프로필
 * - src/main/resources/menu/extra-meals.tsv   : 추천 AI 가 모르는 새 식사 메뉴(9로 시작). 다섯째 칸이 알레르기 재료
 * Spring MenuProfiles.loadExtras 와 같은 규칙으로 읽는다(셋째 칸 + 다섯째 칸을 합쳐 a).
 * 다섯째 칸이 빈 줄은 재료를 모르는 메뉴라 표에 넣지 않는다(표에 없는 메뉴는 알레르기 등록 회원에게 올리지 않는다).
 *
 *   npm run menu:sync -- <TimeToEat 경로>    파일을 다시 쓴다
 *   npm run menu:check -- <TimeToEat 경로>   다르면 실패(exit 1)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'src/domain/menu/data/menu-profile.ts',
);
const ALLERGY_CODE = /^900200(0[1-7])$/;

export function codes(cell) {
  const t = (cell ?? '').trim();
  return t ? t.split(/\s*,\s*/) : [];
}

/** Spring MenuProfiles.loadExtras 와 같은 규칙 */
export function parseExtras(tsv) {
  const out = {};
  for (const line of tsv.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length < 4) throw new Error(`extra-meals.tsv 칸이 모자라요: ${line}`);
    const known = f.length >= 5 && f[4].trim() !== '';
    if (!known) continue;
    const a = [...codes(f[2])];
    if (f[4].trim() !== '-')
      for (const c of codes(f[4])) {
        if (!ALLERGY_CODE.test(c))
          throw new Error(
            `extra-meals.tsv 재료 코드가 이상해요: ${c} / ${line}`,
          );
        if (!a.includes(c)) a.push(c);
      }
    out[f[0].trim()] = { m: 1, c: codes(f[1]), a };
  }
  return out;
}

export function render(base, extras) {
  const all = { ...base };
  for (const [code, p] of Object.entries(extras)) {
    if (all[code]) throw new Error(`두 표에 같은 코드가 있어요: ${code}`);
    all[code] = p;
  }
  const list = (xs) => `[${xs.map((x) => `'${x}'`).join(', ')}]`;
  const rows = Object.keys(all)
    .sort()
    .map((k) => {
      const p = all[k];
      return `  '${k}': { m: ${p.m}, c: ${list(p.c)}, a: ${list(p.a)} },`;
    });
  return `/**
 * 메뉴 코드별 프로필. 추천 AI 메뉴 405개 + 추천 AI 가 모르는 새 식사 메뉴(9로 시작).
 * - m: 1 이면 밖에서 한 끼로 고를 만한 식사 메뉴. 0 이면 반찬·김치·떡·국 같은 곁들이(투표에 올리지 않는다)
 * - c: 음식 종류 코드(온보딩 취향 90010001 한식 … 90010009 카페/디저트)
 * - a: 들어 있을 수 있는 재료 묶음 코드(온보딩 알레르기·못 먹는 것 90020001 계란 … 90020012 특이 식감)
 *
 * 이 파일은 직접 고치지 않는다. scripts/menu-profile.mjs 가 TimeToEat 의
 * resources/menu/menu-profile.json 과 extra-meals.tsv 로 만든다. Spring 표를 먼저 고치고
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
  const extras = parseExtras(
    readFileSync(join(dir, 'extra-meals.tsv'), 'utf8'),
  );
  const text = render(base, extras);
  const count = Object.keys(base).length + Object.keys(extras).length;
  if (check) {
    if (readFileSync(OUT, 'utf8') !== text) {
      console.error(
        'menu-profile.ts 가 TimeToEat 메뉴 표와 다릅니다. npm run menu:sync -- <TimeToEat 경로> 로 다시 만드세요.',
      );
      process.exit(1);
    }
    console.log(`menu-profile.ts 가 TimeToEat 표와 같습니다 (${count}개)`);
    return;
  }
  writeFileSync(OUT, text);
  console.log(`menu-profile.ts 를 다시 만들었습니다 (${count}개)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  main();
