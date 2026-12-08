import { menuSearchWord } from './menu-search-word';

describe('식당 검색어(AI3-06)', () => {
  it('분류용 메뉴 이름을 간판 이름으로 바꾼다', () => {
    expect(menuSearchWord('일반비빔밥')).toBe('비빔밥');
    expect(menuSearchWord('돼지고기김치찌개')).toBe('김치찌개');
    expect(menuSearchWord('돼지고기볶음')).toBe('제육볶음');
    expect(menuSearchWord(' 소고기국밥 ')).toBe('국밥');
  });

  it('목록에 없는 이름은 그대로, 빈 값은 빈 문자열', () => {
    expect(menuSearchWord('연어초밥')).toBe('연어초밥');
    expect(menuSearchWord('소고기미역국')).toBe('소고기미역국');
    expect(menuSearchWord(undefined)).toBe('');
    expect(menuSearchWord('  ')).toBe('');
  });
});
