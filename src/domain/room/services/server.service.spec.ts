import { of } from 'rxjs';
import type { HttpService } from '@nestjs/axios';
import {
  INVITATION_ROOM_ID,
  restaurantPlaceOf,
  ServerService,
} from './server.service';

describe('ServerService.saveInvitationResult (TimeToEat#399 그룹 초대)', () => {
  const env = { ...process.env };
  let post: jest.Mock;
  let service: ServerService;
  const result = {
    meetingAt: '2026-12-01T13:00:00+09:00',
    location: '강남역',
    restaurant: '초밥집',
  };

  beforeEach(() => {
    process.env.ROOM_RESULT_KEY = 'k';
    process.env.SPRING_API_SERVER = 'http://spring/api/v1';
    post = jest.fn(() => of({ data: {} }));
    service = new ServerService({ post } as unknown as HttpService);
  });
  afterAll(() => {
    process.env = env;
  });

  it('1:1 초대 방은 초대 결과 주소로 보낸다', async () => {
    await service.saveInvitationResult('12', result);
    expect(post).toHaveBeenCalledWith(
      'http://spring/api/v1/meetings/invitations/12/result',
      { invitationId: 12, ...result },
      expect.objectContaining({ headers: { 'X-Room-Key': 'k' } }),
    );
  });

  it('그룹 초대 방(g3)은 그룹 결과 주소로 보낸다', async () => {
    await service.saveInvitationResult('g3', result);
    expect(post).toHaveBeenCalledWith(
      'http://spring/api/v1/meetings/invitation-groups/3/result',
      { groupId: 3, ...result },
      expect.objectContaining({ headers: { 'X-Room-Key': 'k' } }),
    );
  });

  it('초대 방 id 는 숫자 또는 g+숫자만', () => {
    expect(INVITATION_ROOM_ID.test('12')).toBe(true);
    expect(INVITATION_ROOM_ID.test('g3')).toBe(true);
    expect(INVITATION_ROOM_ID.test('g')).toBe(false);
    expect(INVITATION_ROOM_ID.test('x3')).toBe(false);
    expect(INVITATION_ROOM_ID.test('3g')).toBe(false);
  });
});

describe('restaurantPlaceOf (TimeToEat#470 식당 위치)', () => {
  it('카카오 검색 결과에서 위치를 꺼낸다', () => {
    expect(
      restaurantPlaceOf({
        id: '123',
        name: '지우개 구리점',
        lat: 37.6033,
        lng: 127.1436,
        x: '127.1436',
        y: '37.6033',
        road_address_name: '경기 구리시 건원대로 34번길 5',
        address_name: '경기 구리시 인창동 1',
        place_url: 'http://place.map.kakao.com/123',
      }),
    ).toEqual({
      placeId: '123',
      lat: 37.6033,
      lng: 127.1436,
      address: '경기 구리시 건원대로 34번길 5',
      placeUrl: 'http://place.map.kakao.com/123',
    });
  });

  it('lat·lng 가 없으면 카카오 원본 x·y 를 쓰고, 좌표가 없으면 보내지 않는다', () => {
    expect(restaurantPlaceOf({ id: 1, x: '127.1', y: '37.5' })).toEqual({
      placeId: '1',
      lat: 37.5,
      lng: 127.1,
    });
    expect(restaurantPlaceOf({ id: '1', name: '초밥집' })).toBeUndefined();
    expect(restaurantPlaceOf({ lat: 'abc', lng: 127 })).toBeUndefined();
    expect(restaurantPlaceOf(undefined)).toBeUndefined();
  });
});

describe('ServerService.saveConfirmedRestaurant (식당 위치)', () => {
  const env = { ...process.env };
  afterAll(() => {
    process.env = env;
  });
  it('위치가 있으면 함께, 없으면 지금처럼 이름만 보낸다', async () => {
    process.env.ROOM_RESULT_KEY = 'k';
    process.env.SPRING_API_SERVER = 'http://spring/api/v1';
    const post = jest.fn(() => of({ data: {} }));
    const service = new ServerService({ post } as unknown as HttpService);
    const place = { placeId: '1', lat: 37.5, lng: 127.1 };
    await service.saveConfirmedRestaurant('7', '초밥집', place);
    expect(post).toHaveBeenLastCalledWith(
      'http://spring/api/v1/meetings/7/result',
      { restaurant: '초밥집', restaurantPlace: place },
      expect.anything(),
    );
    await service.saveConfirmedRestaurant('7', '초밥집');
    expect(post).toHaveBeenLastCalledWith(
      'http://spring/api/v1/meetings/7/result',
      { restaurant: '초밥집' },
      expect.anything(),
    );
  });
});
