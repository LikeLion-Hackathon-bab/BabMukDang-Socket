import { of, throwError } from 'rxjs';
import type { HttpService } from '@nestjs/axios';
import {
  DEFAULT_RESULT_TIMEOUT_MS,
  INVITATION_ROOM_ID,
  RESULT_TIMEOUT_MS,
  ServerService,
  resultTimeoutMs,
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

  it('SOCKET_TO_SPRING_KEY 가 있으면 그 키를 보낸다(RX-6)', async () => {
    process.env.SOCKET_TO_SPRING_KEY = 's2s';
    try {
      await service.saveInvitationResult('12', result);
      expect(post).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.objectContaining({ headers: { 'X-Room-Key': 's2s' } }),
      );
    } finally {
      delete process.env.SOCKET_TO_SPRING_KEY;
    }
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

describe('결과 저장 시간 제한', () => {
  it('운영(NODE_ENV 가 test 가 아님)은 환경 변수가 있어도 기본 5초', () => {
    expect(DEFAULT_RESULT_TIMEOUT_MS).toBe(5000);
    expect(
      resultTimeoutMs({
        NODE_ENV: 'production',
        ROOM_RESULT_TIMEOUT_MS: '100',
      }),
    ).toBe(5000);
    expect(resultTimeoutMs({ ROOM_RESULT_TIMEOUT_MS: '100' })).toBe(5000);
  });

  it('시험에서는 환경 변수로 줄인다. 잘못된 값이면 기본값', () => {
    const t = (v?: string) =>
      resultTimeoutMs({ NODE_ENV: 'test', ROOM_RESULT_TIMEOUT_MS: v });
    expect(t('300')).toBe(300);
    expect(t(undefined)).toBe(5000);
    expect(t('')).toBe(5000);
    expect(t('abc')).toBe(5000);
    expect(t('-1')).toBe(5000);
    expect(t('0')).toBe(5000);
    expect(t('1.5')).toBe(5000);
  });

  it('jest 설정(test/jest-setup.ts)이 넣은 값을 요청 timeout 으로 쓴다', async () => {
    expect(RESULT_TIMEOUT_MS).toBe(Number(process.env.ROOM_RESULT_TIMEOUT_MS));
    const env = { ...process.env };
    process.env.ROOM_RESULT_KEY = 'k';
    process.env.SPRING_API_SERVER = 'http://spring/api/v1';
    const post: jest.Mock = jest.fn(() => of({ data: {} }));
    try {
      await new ServerService({
        post,
      } as unknown as HttpService).saveConfirmedRestaurant('7', '초밥집');
      expect(post).toHaveBeenCalledWith(
        expect.any(String),
        expect.anything(),
        expect.objectContaining({ timeout: RESULT_TIMEOUT_MS }),
      );
    } finally {
      process.env = env;
    }
  });
});
