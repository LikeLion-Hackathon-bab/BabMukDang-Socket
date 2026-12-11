#!/usr/bin/env node
// Spring 의 새 메뉴(9로 시작) 프로필 표를 Socket 으로 옮긴다.
// 쓰는 법: node scripts/sync-extra-meals.mjs <timetoeat 저장소 경로>
// 1) <timetoeat>/src/main/resources/menu/extra-meals.tsv 를 test/fixtures/timetoeat-menu/ 에 그대로 복사한다
// 2) 같은 내용으로 src/domain/menu/data/extra-menu-profile.ts 를 다시 만든다
// 규칙은 Spring MenuProfiles.loadExtras 와 같다.
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const springRoot = process.argv[2];
if (!springRoot) {
  console.error(
    '쓰는 법: node scripts/sync-extra-meals.mjs <timetoeat 저장소 경로>',
  );
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(springRoot, 'src/main/resources/menu/extra-meals.tsv');
const fixture = join(root, 'test/fixtures/timetoeat-menu/extra-meals.tsv');
const out = join(root, 'src/domain/menu/data/extra-menu-profile.ts');

const ALLERGY_CODE = /^900200(0[1-7])$/;
const codes = (cell) => (cell.trim() ? cell.trim().split(/\s*,\s*/) : []);

const rows = [];
for (const line of readFileSync(source, 'utf8').split('\n')) {
  if (!line.trim() || line.startsWith('#')) continue;
  const f = line.split('\t');
  if (f.length < 4) throw new Error(`칸이 모자라요: ${line}`);
  // 다섯째 칸이 비면 재료를 모르는 메뉴. 재료가 정말 없으면 '-' 로 적는다
  const known = f.length >= 5 && f[4].trim() !== '';
  const a = [...codes(f[2])];
  if (known && f[4].trim() !== '-') {
    for (const c of codes(f[4])) {
      if (!ALLERGY_CODE.test(c))
        throw new Error(`재료 코드가 이상해요: ${c} / ${line}`);
      if (!a.includes(c)) a.push(c);
    }
  }
  rows.push({
    code: f[0].trim(),
    label: f[3].trim(),
    c: codes(f[1]),
    a,
    known,
  });
}

const q = (xs) => `[${xs.map((x) => `'${x}'`).join(', ')}]`;
const body = rows
  .map(
    (r) =>
      `  '${r.code}': { m: 1, c: ${q(r.c)}, a: ${q(r.a)}, allergyKnown: ${r.known}, label: '${r.label}' },`,
  )
  .join('\n');

writeFileSync(
  out,
  `/**
 * 추천 AI 가 모르는 새 메뉴(9로 시작하는 코드)의 프로필. Spring resources/menu/extra-meals.tsv 에서 만든다.
 * 손으로 고치지 않는다. Spring 파일이 바뀌면 \`node scripts/sync-extra-meals.mjs <timetoeat 경로>\` 로 다시 만든다.
 * - a: 싫어할 수 있는 재료(넷째 칸) + 알레르기 재료(다섯째 칸)
 * - allergyKnown: 다섯째 칸이 있는 줄. false 면 재료를 모르는 메뉴로 보고 알레르기 등록자에게 올리지 않는다
 * - label: 메뉴 이름(넷째 칸). 조율방 메뉴판에 새 메뉴를 올릴 때 쓴다
 */
import type { MenuProfile } from './menu-profile';

export interface ExtraMenuProfile extends MenuProfile {
  allergyKnown: boolean;
  label: string;
}

// prettier-ignore
export const EXTRA_MENU_PROFILE: Record<string, ExtraMenuProfile> = {
${body}
};
`,
);
copyFileSync(source, fixture);
console.log(`${rows.length}개 메뉴 → ${out}`);
