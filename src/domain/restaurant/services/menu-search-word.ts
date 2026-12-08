/**
 * 메뉴 이름 → 식당 검색어. 메뉴 목록 이름 일부는 분류용이라('일반비빔밥', '돼지고기김치찌개')
 * 그대로 카카오에 찾으면 식당이 잘 안 나오고, 화면의 '{메뉴} 식당' 이름도 어색하다(AI3-06).
 * 식당 간판에 쓰는 이름으로 바꾼다. 목록에 없는 이름은 그대로 둔다.
 */
const SEARCH_WORD: Record<string, string> = {
  일반비빔밥: '비빔밥',
  일반김밥: '김밥',
  소고기김밥: '김밥',
  소고기국밥: '국밥',
  소고기전골: '전골',
  돼지고기김치찌개: '김치찌개',
  돼지고기수육: '수육',
  돼지고기볶음: '제육볶음',
};

export function menuSearchWord(label: string | undefined | null): string {
  const name = (label ?? '').trim();
  return SEARCH_WORD[name] ?? name;
}
