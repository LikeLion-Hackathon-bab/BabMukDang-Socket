import {
  knownPlaceType,
  PLACE_KINDS,
  placeMenus,
  placeTypeOf,
} from './place-menu';
import { isMealMenu } from '../services/menu-candidates';

describe('식당 종류 표', () => {
  it('카카오 분류를 가장 좁은 칸부터 우리 식당 종류로 바꾼다', () => {
    const cases: Array<[string, string, string | undefined]> = [
      ['음식점 > 일식 > 초밥,롤', 'FD6', 'sushi'],
      ['음식점 > 일식 > 돈까스,우동', 'FD6', 'donkatsu'],
      ['음식점 > 일식', 'FD6', 'japanese'],
      ['음식점 > 한식 > 해물,생선 > 장어', 'FD6', 'eel'],
      ['음식점 > 한식 > 해물,생선 > 회', 'FD6', 'sashimi'],
      ['음식점 > 한식 > 육류,고기 > 삼겹살', 'FD6', 'pork-bbq'],
      ['음식점 > 한식 > 육류,고기 > 곱창,막창', 'FD6', 'gopchang'],
      ['음식점 > 한식 > 육류,고기', 'FD6', 'meat'],
      ['음식점 > 한식 > 국밥', 'FD6', 'gukbap'],
      ['음식점 > 한식 > 냉면', 'FD6', 'naengmyeon'],
      ['음식점 > 한식', 'FD6', 'korean'],
      ['음식점 > 중식 > 중국요리', 'FD6', 'chinese'],
      ['음식점 > 중식 > 양꼬치', 'FD6', 'lamb'],
      ['음식점 > 양식 > 이탈리안', 'FD6', 'italian'],
      ['음식점 > 양식 > 피자 > 도미노피자', 'FD6', 'pizza'],
      ['음식점 > 패스트푸드 > 맥도날드', 'FD6', 'burger'],
      ['음식점 > 치킨 > 교촌치킨', 'FD6', 'chicken'],
      ['음식점 > 분식 > 김밥천국', 'FD6', 'kimbap'], // 가게 이름 칸도 본다
      ['음식점 > 분식', 'FD6', 'bunsik'],
      ['음식점 > 아시아음식 > 베트남음식', 'FD6', 'vietnamese'],
      ['음식점 > 간식 > 제과,베이커리', 'FD6', 'bakery'],
      ['카페 > 커피전문점 > 스타벅스', 'CE7', 'cafe'],
      ['음식점 > 뷔페', 'FD6', 'restaurant'],
      // 식당이 아닌 곳은 종류가 없다
      ['교통,수송 > 지하철,전철 > 수도권2호선', 'SW8', undefined],
      ['', '', undefined],
    ];
    for (const [name, group, key] of cases)
      expect([name, placeTypeOf(name, group)?.key]).toEqual([name, key]);
  });

  it('그룹 코드가 없어도 분류가 음식점·카페로 시작하면 식당으로 본다', () => {
    expect(placeTypeOf('음식점 > 일식 > 초밥,롤', undefined)?.key).toBe(
      'sushi',
    );
    expect(placeTypeOf('카페', undefined)?.key).toBe('cafe');
    expect(placeTypeOf('음식점주차장', undefined)).toBeUndefined();
  });

  it('한 글자 낱말은 똑같을 때만 맞춘다("회"가 "회관"에 걸리지 않는다)', () => {
    expect(placeTypeOf('음식점 > 한식 > 회관', 'FD6')?.key).toBe('korean');
  });

  it('좁은 종류 메뉴 뒤에 넓은 종류 메뉴를 잇고, 중복은 한 번만', () => {
    const menus = placeMenus('sushi');
    expect(menus[0]).toEqual({ code: '96010006', label: '모둠초밥', tier: 0 });
    expect(menus.find((m) => m.label === '라멘')?.tier).toBe(1);
    expect(menus.some((m) => m.label === '라멘')).toBe(true); // 일식으로 이음
    expect(new Set(menus.map((m) => m.code)).size).toBe(menus.length);
    expect(placeMenus('restaurant')).toEqual([]);
    expect(placeMenus(undefined)).toEqual([]);
  });

  it('표는 key 가 겹치지 않고 parent 가 실제로 있으며, 메뉴는 모두 식사 메뉴다', () => {
    const keys = PLACE_KINDS.map((k) => k.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const k of PLACE_KINDS) {
      if (k.parent) expect(keys).toContain(k.parent);
      expect(k.menus.length).toBeGreaterThan(0);
      for (const [code, label] of k.menus) {
        expect(code).toMatch(/^\d{8}$/);
        expect(label.trim()).toBe(label);
        expect([code, isMealMenu(code)]).toEqual([code, true]);
      }
    }
  });

  it('화면이 보낸 종류 key 는 표에 있는 것만 받는다', () => {
    expect(knownPlaceType('sushi')).toEqual({ key: 'sushi', label: '초밥·롤' });
    expect(knownPlaceType('<script>')).toBeUndefined();
  });
});
