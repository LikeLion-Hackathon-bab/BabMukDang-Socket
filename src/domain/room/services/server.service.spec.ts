import { of, throwError } from 'rxjs';
import type { HttpService } from '@nestjs/axios';
import { INVITATION_ROOM_ID, ServerService } from './server.service';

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

describe('ServerService.saveConfirmedRestaurant (장소 참조, #176)', () => {
  const env = { ...process.env };
  afterAll(() => {
    process.env = env;
  });
  it('장소 참조가 있으면 함께, 없으면 글자만 보낸다. 좌표·주소는 보내지 않는다', async () => {
    process.env.ROOM_RESULT_KEY = 'k';
    process.env.SPRING_API_SERVER = 'http://spring/api/v1';
    const post = jest.fn(() => of({ data: {} }));
    const service = new ServerService({ post } as unknown as HttpService);
    const ref = {
      placeId: '1',
      placeUrl: 'https://place.map.kakao.com/1',
      query: '초밥',
      group: 'FD6',
      near: { query: '마포' },
    };
    await service.saveConfirmedRestaurant('7', '초밥 식당', ref);
    expect(post).toHaveBeenLastCalledWith(
      'http://spring/api/v1/meetings/7/result',
      { restaurant: '초밥 식당', restaurantRef: ref },
      expect.anything(),
    );
    await service.saveConfirmedRestaurant('7', '초밥 식당');
    expect(post).toHaveBeenLastCalledWith(
      'http://spring/api/v1/meetings/7/result',
      { restaurant: '초밥 식당' },
      expect.anything(),
    );
  });
});

describe('ServerService 결과 저장 재시도(Spring 을 바꿔 띄우는 순간)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.ROOM_RESULT_KEY = 'k';
    process.env.SPRING_API_SERVER = 'http://spring/api/v1';
  });
  afterAll(() => {
    process.env = env;
  });
  const connErr = () =>
    Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });

  it('연결이 거부되면 다시 보내 저장한다', async () => {
    const post = jest
      .fn()
      .mockReturnValueOnce(throwError(connErr))
      .mockReturnValueOnce(of({ data: {} }));
    const service = new ServerService({ post } as unknown as HttpService);
    service.resultConnectRetryDelaysMs = [1, 1];
    await service.saveConfirmedRestaurant('7', '초밥 식당');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('계속 거부되면 정해진 횟수만 보내고 실패로 넘긴다', async () => {
    const post = jest.fn(() => throwError(connErr));
    const service = new ServerService({ post } as unknown as HttpService);
    service.resultConnectRetryDelaysMs = [1, 1];
    await expect(
      service.saveConfirmedRestaurant('7', '초밥 식당'),
    ).rejects.toBeDefined();
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('응답이 온 실패(500)는 다시 보내지 않는다', async () => {
    const err = Object.assign(new Error('500'), {
      response: { status: 500, data: {}, headers: {} },
    });
    const post = jest.fn(() => throwError(() => err));
    const service = new ServerService({ post } as unknown as HttpService);
    service.resultConnectRetryDelaysMs = [1, 1];
    await expect(
      service.saveConfirmedRestaurant('7', '초밥 식당'),
    ).rejects.toBeDefined();
    expect(post).toHaveBeenCalledTimes(1);
  });
});
