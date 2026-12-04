import {
  validBoolean,
  validChatText,
  validDates,
  validId,
  validPlaceRef,
  validMenuItem,
  validTimes,
  WS_LIMITS,
} from './ws-payload';

describe('소켓 입력 검사', () => {
  it('시간 구간은 짧은 문자열 배열만 받는다', () => {
    expect(validTimes({ times: ['12:00–13:00'] })).toEqual(['12:00–13:00']);
    expect(validTimes({ times: [] })).toEqual([]);
    expect(validTimes({ times: [1] })).toBeNull();
    expect(validTimes({ times: [null] })).toBeNull();
    expect(validTimes({ times: '12:00–13:00' })).toBeNull();
    expect(validTimes(null)).toBeNull();
    expect(
      validTimes({ times: Array(WS_LIMITS.maxTimeRanges + 1).fill('a') }),
    ).toBeNull();
    expect(validTimes({ times: ['x'.repeat(21)] })).toBeNull();
  });

  it('날짜는 짧은 문자열 배열만 받는다', () => {
    expect(validDates({ dates: ['2026-12-01'] })).toEqual(['2026-12-01']);
    expect(validDates({ dates: [1, 2] })).toBeNull();
    expect(validDates({ dates: Array(366).fill('2026-12-01') })).toHaveLength(
      366,
    );
    expect(validDates({ dates: Array(367).fill('2026-12-01') })).toBeNull();
  });

  it('채팅은 1–500자 문자열만 받는다', () => {
    expect(validChatText({ text: '안녕' })).toBe('안녕');
    expect(validChatText({ text: '   ' })).toBeNull();
    expect(validChatText({ text: 'a'.repeat(501) })).toBeNull();
    expect(validChatText({ text: { a: 1 } })).toBeNull();
  });

  it('id 는 128자 이하 문자열만 받는다', () => {
    expect(validId({ menuId: 'KOREAN' }, 'menuId')).toBe('KOREAN');
    expect(validId({ menuId: 'a'.repeat(129) }, 'menuId')).toBeNull();
    expect(validId({ menuId: 3 }, 'menuId')).toBeNull();
    expect(validId({}, 'menuId')).toBeNull();
  });

  it('준비 상태는 boolean 만 받는다', () => {
    expect(validBoolean({ isReady: true }, 'isReady')).toBe(true);
    expect(validBoolean({ isReady: 'true' }, 'isReady')).toBeNull();
  });

  it('메뉴 제외는 code·label 만 남긴다', () => {
    expect(
      validMenuItem({ code: 'A', label: '한식', big: 'x'.repeat(10_000) }),
    ).toEqual({ code: 'A', label: '한식' });
    expect(validMenuItem({ code: 'A' })).toBeNull();
    expect(validMenuItem({ code: 'A', label: 'x'.repeat(101) })).toBeNull();
  });

  it('장소는 장소 참조만 받는다(#176)', () => {
    expect(validPlaceRef({ ref: { lat: 37.5, lng: 127 } })).toEqual({
      lat: 37.5,
      lng: 127,
    });
    expect(
      validPlaceRef({ ref: { placeId: '9', query: '강남역', placeName: 'x' } }),
    ).toEqual({
      placeId: '9',
      placeUrl: 'https://place.map.kakao.com/9',
      query: '강남역',
    });
    expect(validPlaceRef({ lat: 37.5, lng: 127 })).toBeNull();
    expect(validPlaceRef({ ref: { lat: '37', lng: 127 } })).toBeNull();
    expect(validPlaceRef({ ref: { lat: 91, lng: 127 } })).toBeNull();
    expect(validPlaceRef({ ref: { placeId: '9' } })).toBeNull();
    expect(validPlaceRef({ ref: { query: 'x'.repeat(101) } })).toBeNull();
  });
});
