import { of } from 'rxjs';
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
