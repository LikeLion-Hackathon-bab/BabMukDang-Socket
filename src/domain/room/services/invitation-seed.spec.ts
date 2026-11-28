import { RoomStoreService } from 'src/domain/room/services/room.service';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };

describe('초대방 시드 참가자 이름', () => {
  // Spring InvitationSocketRequestDto 의 participants 는 공고와 같은 ParticipationSocketDto(userId, userName, userProfileImageURL)
  const fromSpring = {
    invitationId: '7',
    participants: [
      { userId: '1', userName: '김민준', userProfileImageURL: 'a.png' },
      { userId: '2', userName: '최서연', userProfileImageURL: '' },
    ],
    recentMenu: [],
  };
  const names = (store: RoomStoreService, roomId: string) =>
    [...store.getParticipants(roomId).values()].map((p) => p.username);

  it('새 방: Spring 이 보낸 userName 을 참가자 이름으로 쓴다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    store.seedFromInvitation('invitation:7', fromSpring as never);
    expect(names(store, 'invitation:7')).toEqual(['김민준', '최서연']);
  });

  it('이미 있는 방에 다시 시드해도 새로 들어온 사람 이름이 빈칸이 아니다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    store.seedFromInvitation('invitation:7', {
      ...fromSpring,
      participants: [fromSpring.participants[0]],
    } as never);
    store.seedFromInvitation('invitation:7', fromSpring as never, true);
    expect(names(store, 'invitation:7')).toEqual(['김민준', '최서연']);
  });

  it('예전 형식(username)도 받는다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    store.seedFromInvitation('invitation:8', {
      invitationId: '8',
      participants: [{ userId: '3', username: '박지윤' }],
      recentMenu: [],
    } as never);
    expect(names(store, 'invitation:8')).toEqual(['박지윤']);
  });
});
