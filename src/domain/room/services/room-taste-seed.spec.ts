import { RoomStoreService } from 'src/domain/room/services/room.service';
import {
  deserializeRoom,
  serializeRoom,
} from 'src/domain/room/persistence/room-snapshot.codec';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };

describe('방 시드의 참여자 음식 취향', () => {
  const dto = {
    announcementId: '1',
    location: '강남역',
    meetingAt: '2026-12-01T12:00:00',
    participants: [
      { userId: '1', userName: '김민준', userProfileImageURL: '' },
      { userId: '2', userName: '최서연', userProfileImageURL: '' },
    ],
    recentMenu: [
      { userId: '1', menu: [], likes: ['90010002'], allergies: ['90020005'] },
      { userId: '2', menu: [] }, // 예전 Spring: 취향 필드 없음
    ],
  };

  it('Spring 이 보낸 취향을 참여자별로 담고, 없는 사람은 비운다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    store.seedFromAnnouncement('announcement:1', dto as never);
    const room = store.getRoom('announcement:1')!;
    expect(room.tastes?.get('1')).toEqual({
      likes: ['90010002'],
      dislikes: [],
      allergies: ['90020005'],
      customAllergies: [],
    });
    expect(room.tastes?.has('2')).toBe(false);
  });

  it('나중에 들어온 사람의 취향도 더하고, 저장했다 읽어도 남는다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    store.seedFromAnnouncement('announcement:1', {
      ...dto,
      participants: [dto.participants[0]],
      recentMenu: [dto.recentMenu[0]],
    } as never);
    store.seedFromAnnouncement('announcement:1', {
      ...dto,
      participants: [
        ...dto.participants,
        { userId: '3', userName: '박지윤', userProfileImageURL: '' },
      ],
      recentMenu: [
        ...dto.recentMenu,
        { userId: '3', menu: [], customAllergies: ['새우'] },
      ],
    } as never);
    const room = store.getRoom('announcement:1')!;
    expect(room.tastes?.get('3')?.customAllergies).toEqual(['새우']);
    const back = deserializeRoom(serializeRoom(room))!;
    expect(back.tastes?.get('1')?.allergies).toEqual(['90020005']);
    expect(back.tastes?.get('3')?.customAllergies).toEqual(['새우']);
  });
});
