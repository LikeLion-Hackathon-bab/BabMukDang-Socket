import { HttpService } from '@nestjs/axios';
import axios from 'axios';
import type { Server, Socket } from 'socket.io';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { ServerService } from 'src/domain/room/services/server.service';
import { RoomHandlers } from 'src/domain/room/gateway/room.gateway';
import {
  AnnouncementStageMap,
  InvitationStageMap,
} from 'src/domain/common/types/stage';

/**
 * 재조율: 확정 전에 앞 단계로 돌아가 다시 고른다(E2E-17 2단계)
 * - 돌아간 단계와 그 단계에 기대는 뒤 단계 선택만 지운다
 * - 모두의 준비가 풀리고 단계 번호가 올라 옛 화면의 확정(준비)은 거절된다
 * - 방마다 3번, 잠금 중·뒤 단계로는 안 된다
 */
const quiet = {
  log: () => {},
  error: () => {},
  warn: () => {},
  bind: () => ({ log: () => {} }),
};
const serverService = new ServerService(new HttpService(axios.create()));
type Sent = { to: string; ev: string; payload: any };

function setup() {
  const store = new RoomStoreService(quiet as never, serverService);
  store.stageTimerMs = 180_000;
  const sent: Sent[] = [];
  const server = {
    to: (to: string) => ({
      emit: (ev: string, payload: unknown) => sent.push({ to, ev, payload }),
    }),
  } as unknown as Server;
  const h = new RoomHandlers(quiet as never, store, serverService);
  return { store, h, sent, server };
}
function client(id = 'sock-1') {
  const sent: Array<{ ev: string; payload: any }> = [];
  const c = {
    id,
    emit: (ev: string, payload: unknown) => sent.push({ ev, payload }),
    nsp: { to: () => ({ emit: () => {} }) },
  } as unknown as Socket;
  return { c, sent };
}
/** 식당 단계까지 온 방(장소·메뉴·식당 표가 있음) */
function roomAtRestaurant(store: RoomStoreService, roomId: string) {
  store.seedFromAnnouncement(roomId, {
    announcementId: roomId.split(':')[1],
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: ['1', '2', '3'].map((u) => ({
      userId: u,
      userName: `이름${u}`,
      userProfileImageURL: '',
    })) as never,
    recentMenu: [] as never,
  });
  const room = store.getRoom(roomId)!;
  const place = {
    id: 'c1',
    placeName: '합정역',
    lat: 1,
    lng: 2,
    address: '합정',
  };
  room.location = {
    candidates: new Map([['c1', place]]),
    votes: new Map([['c1', new Set(['1', '2', '3'])]]),
    maxCandidates: 6,
  };
  room.excludeMenu = {
    userExclusions: new Map([
      ['1', new Map([['09', { code: '09', label: '회' } as never]])],
    ]),
    maxExclusionsPerUser: 3,
  };
  room.menu = {
    availableMenus: [{ code: '01', label: '김치찌개' }] as never,
    menuPerUserSelections: new Map([['김치찌개', new Set(['1', '2'])]]),
    maxMenusPerUser: 3,
    selectionDeadline: undefined,
  } as never;
  room.restaurant = {
    initialRestaurants: [{ id: 'r1', name: '찌개집' }] as never,
    restaurantUserList: new Map([['1', 'r1']]),
  } as never;
  room.final.location = place as never;
  room.final.excludeMenu = [{ code: '09', label: '회' }] as never;
  room.final.menu = { code: '01', label: '김치찌개' } as never;
  room.final.restaurant = { id: 'r1', name: '찌개집' } as never;
  store.setStage(roomId, 'restaurant');
  store.startStageClock(roomId);
  return room;
}

describe('재조율', () => {
  it('식당에서 장소 투표로 돌아가면 장소 표·식당만 지우고 메뉴는 남긴다', () => {
    const { store, h, sent, server } = setup();
    const ROOM = 'announcement:801';
    const room = roomAtRestaurant(store, ROOM);
    store.updateParticipantReadyState(ROOM, '1', true);
    const seq = store.getStageSeq(ROOM);
    const { c } = client();
    h.handleRecoordinate(
      server,
      c,
      ROOM,
      { userId: '3' } as never,
      { stage: 'location-vote', stageSeq: seq },
      AnnouncementStageMap,
    );
    expect(store.getStage(ROOM)).toBe('location-vote');
    expect(room.location!.candidates.size).toBe(1);
    expect(room.location!.votes.get('c1')!.size).toBe(0);
    expect(room.final.location).toBeUndefined();
    expect(room.restaurant).toBeUndefined();
    expect(room.final.restaurant).toBeUndefined();
    expect(room.final.menu).toEqual(
      expect.objectContaining({ label: '김치찌개' }),
    );
    expect(room.menu!.menuPerUserSelections.get('김치찌개')!.size).toBe(2);
    expect(store.getParticipantReadyCount(ROOM)).toBe(0);
    const changed = sent.find((s) => s.ev === 'stage-changed')!.payload;
    expect(changed).toEqual(
      expect.objectContaining({
        stage: 'location-vote',
        reason: 'recoordinate',
        by: '이름3',
        message: '이름3님이 장소를 다시 고르자고 했어요.',
        stageSeq: seq + 1,
      }),
    );
    expect(changed.deadlineAt).toBeGreaterThan(Date.now());
    store.deleteRoom(ROOM);
  });

  it('메뉴 제외로 돌아가면 제외·메뉴판·식당을 지운다', () => {
    const { store } = setup();
    const ROOM = 'announcement:802';
    const room = roomAtRestaurant(store, ROOM);
    expect(store.recoordinate(ROOM, 'exclude-menu', AnnouncementStageMap)).toBe(
      'ok',
    );
    expect(room.excludeMenu!.userExclusions.size).toBe(0);
    expect(room.final.excludeMenu).toBeUndefined();
    expect(room.menu).toBeUndefined();
    expect(room.final.menu).toBeUndefined();
    expect(room.restaurant).toBeUndefined();
    expect(room.final.location).toBeDefined();
    store.deleteRoom(ROOM);
  });

  it('돌아간 뒤 옛 단계 번호로 보낸 준비(확정)는 받지 않는다', () => {
    const { store, h, server } = setup();
    const ROOM = 'announcement:803';
    roomAtRestaurant(store, ROOM);
    const oldSeq = store.getStageSeq(ROOM);
    const { c } = client();
    h.handleRecoordinate(
      server,
      c,
      ROOM,
      { userId: '1' } as never,
      { stage: 'menu' },
      AnnouncementStageMap,
    );
    const late = client('sock-2');
    h.handleReadyState(late.c, { isReady: true, stageSeq: oldSeq }, ROOM, {
      userId: '2',
    } as never);
    expect(store.getParticipants(ROOM).get('2')!.ready).toBe(false);
    expect(
      late.sent.find((s) => s.ev === 'action-rejected')!.payload.reason,
    ).toBe('stale-stage');
    store.deleteRoom(ROOM);
  });

  it('지금보다 뒤 단계, 없는 단계, 잠금 중, 4번째는 거절한다', () => {
    const { store, h, server } = setup();
    const ROOM = 'announcement:804';
    roomAtRestaurant(store, ROOM);
    expect(store.recoordinate(ROOM, 'restaurant', AnnouncementStageMap)).toBe(
      'invalid',
    );
    expect(store.recoordinate(ROOM, 'date', AnnouncementStageMap)).toBe(
      'invalid',
    );
    store.setStage(ROOM, 'location-vote');
    expect(store.recoordinate(ROOM, 'menu', AnnouncementStageMap)).toBe(
      'not-before',
    );
    store.setStage(ROOM, 'restaurant');
    store.beginTransition(ROOM);
    expect(store.recoordinate(ROOM, 'menu', AnnouncementStageMap)).toBe(
      'locked',
    );
    store.endTransition(ROOM);
    for (let i = 0; i < 3; i++) {
      expect(store.recoordinate(ROOM, 'menu', AnnouncementStageMap)).toBe('ok');
      store.setStage(ROOM, 'restaurant');
    }
    const { c, sent } = client();
    h.handleRecoordinate(
      server,
      c,
      ROOM,
      { userId: '1' } as never,
      { stage: 'menu' },
      AnnouncementStageMap,
    );
    expect(sent[0].payload).toEqual(
      expect.objectContaining({
        reason: 'recoordinate-limit',
        message: '다시 고르기는 대기실마다 3번까지 할 수 있어요.',
      }),
    );
    expect(store.getStage(ROOM)).toBe('restaurant');
    store.deleteRoom(ROOM);
  });

  it('한 사람은 한 번만 돌아갈 수 있다(방 한도를 혼자 다 쓰지 못함)', () => {
    const { store, h, server } = setup();
    const ROOM = 'announcement:805';
    roomAtRestaurant(store, ROOM);
    expect(store.recoordinate(ROOM, 'menu', AnnouncementStageMap, '1')).toBe(
      'ok',
    );
    store.setStage(ROOM, 'restaurant');
    const { c, sent } = client();
    h.handleRecoordinate(
      server,
      c,
      ROOM,
      { userId: '1' } as never,
      { stage: 'menu' },
      AnnouncementStageMap,
    );
    expect(sent[0].payload).toEqual(
      expect.objectContaining({
        reason: 'recoordinate-user-limit',
        message: '다시 고르기는 한 사람이 1번까지 할 수 있어요.',
      }),
    );
    expect(store.getStage(ROOM)).toBe('restaurant');
    // 다른 사람은 아직 돌아갈 수 있다. 횟수는 스냅샷에 남는다
    expect(store.recoordinate(ROOM, 'menu', AnnouncementStageMap, '2')).toBe(
      'ok',
    );
    expect(store.getRoom(ROOM)!.recoordinatedBy).toEqual({ '1': 1, '2': 1 });
    store.deleteRoom(ROOM);
  });

  it('초대방은 날짜로 돌아가면 날짜 선택과 시간을 지운다', () => {
    const { store } = setup();
    const ROOM = 'invitation:805';
    store.seedFromInvitation(ROOM, {
      invitationId: '805',
      participants: [
        { userId: '1', userName: 'a', userProfileImageURL: '' },
        { userId: '2', userName: 'b', userProfileImageURL: '' },
      ] as never,
      recentMenu: [] as never,
    });
    const room = store.getRoom(ROOM)!;
    room.date = { pickedByUser: new Map([['1', ['2026-12-01']]]) };
    room.time = { pickedByUser: new Map([['1', ['12:00–13:00']]]) } as never;
    room.final.date = '2026-12-01';
    room.final.time = '12:00–13:00';
    store.setStage(ROOM, 'location-vote');
    expect(store.recoordinate(ROOM, 'date', InvitationStageMap)).toBe('ok');
    expect(store.getStage(ROOM)).toBe('date');
    expect(room.date.pickedByUser.size).toBe(0);
    expect(room.time).toBeUndefined();
    expect(room.final.date).toBe('');
    expect(room.final.time).toBe('');
    store.deleteRoom(ROOM);
  });
});
