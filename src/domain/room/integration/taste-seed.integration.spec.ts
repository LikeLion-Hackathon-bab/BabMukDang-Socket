/**
 * Spring 이 recentMenu 항목에 음식 취향을 같이 보내도 공고 시드 API 가 받는다(ValidationPipe whitelist·forbidNonWhitelisted).
 */
import type { INestApplication } from '@nestjs/common';
import type { RoomStoreService } from 'src/domain/room/services/room.service';
import { ANNOUNCEMENT_ROOM_STORE } from 'src/namespace/announcement.handlers';
import { QA_ENV, bootApp } from './harness';

jest.setTimeout(30_000);

describe('공고 시드: 참여자 음식 취향', () => {
  let app: INestApplication | undefined;
  afterEach(async () => {
    if (app) await app.close();
    app = undefined;
  });

  it('취향 필드가 있어도 2xx 이고 방에 담긴다', async () => {
    const booted = await bootApp(0);
    app = booted.app;
    const roomId = `${Date.now() % 100000}9`;
    const res = await fetch(
      `http://127.0.0.1:${booted.port}/api/announcement/${roomId}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Room-Key': QA_ENV.ROOM_RESULT_KEY,
        },
        body: JSON.stringify({
          announcementId: roomId,
          location: '서울 마포구',
          meetingAt: '2026-12-01T12:00',
          participants: [
            { userId: '21', userName: 'a', userProfileImageURL: '' },
          ],
          recentMenu: [
            {
              userId: '21',
              menu: [],
              likes: ['90010002'],
              dislikes: [],
              allergies: ['90020005'],
              customAllergies: ['새우'],
            },
          ],
        }),
      },
    );
    expect(res.status).toBeLessThan(300);
    // 공고 방 저장소는 문자열 토큰으로 주입된다(app.controller.ts)
    const store = app.get<RoomStoreService>(ANNOUNCEMENT_ROOM_STORE, {
      strict: false,
    });
    const room = store.getRoom(`announcement:${roomId}`);
    expect(room?.tastes?.get('21')?.allergies).toEqual(['90020005']);
    expect(room?.tastes?.get('21')?.customAllergies).toEqual(['새우']);
  });
});
