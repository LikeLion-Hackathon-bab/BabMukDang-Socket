import type { Socket } from 'socket.io';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { ChatHandlers } from './chat.gateway';

/** #154: 채팅 이름은 방 명단의 닉네임. 토큰 이름은 바꾸기 전 이름일 수 있다 */
const quiet = { log: () => {}, error: () => {}, warn: () => {} };

function setup() {
  const store = new RoomStoreService(quiet as never, {} as never);
  const chat = new ChatHandlers(quiet as never, store);
  const R = 'announcement:1';
  store.seedFromAnnouncement(R, {
    announcementId: '1',
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: [
      { userId: '1', userName: '떵이' },
      { userId: '2', userName: '똥휘' },
    ] as never,
    recentMenu: [] as never,
  });
  const room: Array<{ ev: string; payload: any }> = [];
  const client = {
    to: () => ({
      emit: (ev: string, payload: unknown) => room.push({ ev, payload }),
    }),
  } as unknown as Socket;
  return { store, chat, R, room, client };
}

describe('채팅 보낸 사람 이름', () => {
  it('토큰 이름이 달라도 방 명단의 닉네임으로 보낸다', () => {
    const t = setup();
    t.chat.handleChatMessage(t.client, { text: '하이' } as never, t.R, {
      userId: '1',
      username: '정수현',
    } as never);
    expect(t.room[0].payload.user).toEqual({ userId: '1', username: '떵이' });
    expect(t.store.getRoom(t.R)!.chat[0].user.username).toBe('떵이');
  });

  it('명단에 없으면 토큰 이름을 쓰고, 토큰의 다른 값은 싣지 않는다', () => {
    const t = setup();
    t.chat.handleChatMessage(t.client, { text: '하이' } as never, t.R, {
      userId: '9',
      username: '손님',
      exp: 123,
    } as never);
    expect(t.room[0].payload.user).toEqual({ userId: '9', username: '손님' });
  });
});
