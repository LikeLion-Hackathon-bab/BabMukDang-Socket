import { restaurantInfoOf } from './location.service';

describe('장소 후보의 식당 정보(restaurantInfoOf)', () => {
  it('식당이면 우리 식당 종류와 카카오 id·장소 주소만 남기고 분류 원문은 버린다', () => {
    const info = restaurantInfoOf({
      placeName: '스시도쿠',
      categoryName: '음식점 > 일식 > 초밥,롤',
      categoryGroupCode: 'FD6',
      placeId: '12345',
      placeUrl: 'http://place.map.kakao.com/12345',
    });
    expect(info).toEqual({
      placeType: { key: 'sushi', label: '초밥·롤' },
      placeId: '12345',
      placeUrl: 'http://place.map.kakao.com/12345',
    });
    expect(JSON.stringify(info)).not.toContain('음식점');
  });

  it('지하철역·지도에서 고른 위치·옛 화면은 아무것도 붙이지 않는다', () => {
    expect(
      restaurantInfoOf({
        categoryName: '교통,수송 > 지하철,전철 > 수도권2호선',
        categoryGroupCode: 'SW8',
        placeId: '1',
      }),
    ).toEqual({});
    expect(restaurantInfoOf({ placeName: '서울 중구 세종대로 110' })).toEqual(
      {},
    );
    expect(restaurantInfoOf(undefined)).toEqual({});
  });

  it('이상한 id·외부 주소·너무 긴 분류는 받지 않는다', () => {
    expect(
      restaurantInfoOf({
        categoryName: '음식점 > 한식',
        categoryGroupCode: 'FD6',
        placeId: '12a',
        placeUrl: 'javascript:alert(1)',
      }),
    ).toEqual({ placeType: { key: 'korean', label: '한식' } });
    expect(
      restaurantInfoOf({
        categoryName: '음식점 > ' + '가'.repeat(200),
        categoryGroupCode: 'X'.repeat(20),
      }),
    ).toEqual({});
  });
});
