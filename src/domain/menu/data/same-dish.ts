/**
 * 이름만 다르고 같은 음식인 메뉴 묶음. 메뉴판 한 장·다시 추천받기에 같은 음식이 두 번 오르지 않게 하고,
 * 제외한 메뉴(최근 먹은 메뉴 빼기)의 같은 음식도 뺀다.
 * Spring resources/menu/same-dish.tsv 와 같아야 한다. 복사본 test/fixtures/timetoeat-menu/same-dish.tsv 와
 * same-dish.spec.ts 가 비교하고, CI(menu:check)가 복사본과 Spring 파일을 비교한다.
 * 이름이 똑같은 코드(소머리국밥 두 줄)는 메뉴판이 이름으로도 거르므로 여기 없어도 된다.
 */
// prettier-ignore
export const SAME_DISH: string[][] = [
  ['04013024', '04012004', '04013003'], // 뼈해장국·뼈다귀해장국·감자탕
  ['01015012', '04011010'], // 순대국밥·순대국
  ['02011012', '96010013'], // 메밀국수·냉모밀
  ['06012005', '06012008'], // 불고기·소불고기
  ['05012003', '94010009'], // 돼지고기수육·보쌈
];

const BY_CODE = new Map<string, string[]>();
for (const group of SAME_DISH)
  for (const code of group) BY_CODE.set(code, group);

/** 같은 음식 묶음의 코드들(자기 포함). 묶음이 없으면 자기 하나 */
export function sameDish(code: string): string[] {
  return BY_CODE.get(code) ?? [code];
}

/** 같은 음식이면 같은 값(묶음의 첫 코드). 묶음이 없으면 코드 그대로 */
export function dishOf(code: string): string {
  return sameDish(code)[0];
}
