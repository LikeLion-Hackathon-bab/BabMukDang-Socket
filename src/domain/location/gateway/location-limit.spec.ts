import type { Server, Socket } from 'socket.io';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { LocationService } from '../services/location.service';
import { LocationHandlers } from './location.gateway';

/** F48: 장소 후보 1인 2개 한도를 넘으면 넣은 사람에게만 알린다 (#54) */
const quiet = { log: () => {}, error: () => {}, warn: () => {} };

function setup() {
  const store = new RoomStoreService(quiet as never, {} as never);
  const service = new LocationService(store);
  const handlers = new LocationHandlers(quiet as never, service);
  const room: Array<{ ev: string; payload: any }> = [];
  handlers.server = {
    to: () => ({
      emit: (ev: string, payload: unknown) => room.push({ ev, payload }),
    }),
  } as unknown as Server;
  const R = 'announcement:1';
  store.seedFromAnnouncement(R, {
    announcementId: '1',
    location: '마포',
    meetingAt: '2026-12-01T12:00',
    participants: ['1', '2'].map((u) => ({ userId: u, userName: u })) as never,
    recentMenu: [] as never,
  });
  store.setStage(R, 'location');
  const client = (id: string) => {
    const sent: Array<{ ev: string; payload: any }> = [];
    const socket = {
      id,
      emit: (ev: string, payload: unknown) => sent.push({ ev, payload }),
    } as unknown as Socket;
    return { socket, sent };
  };
  const add = (c: Socket, userId: string, placeName: string) =>
    handlers.handleAddLocationCandidate(
      c,
      { placeName, lat: 1, lng: 2, address: placeName } as never,
      R,
      { userId, username: userId } as never,
    );
  const addRaw = (
    c: Socket,
    userId: string,
    p: { placeName: string; lat: number; lng: number; address: string },
  ) =>
    handlers.handleAddLocationCandidate(c, p as never, R, {
      userId,
      username: userId,
    } as never);
  return { service, R, room, client, add, addRaw };
}

describe('F48 장소 후보 한도 안내', () => {
  it('두 개까지는 안내가 없다', () => {
    const t = setup();
    const a = t.client('s1');
    t.add(a.socket, '1', '합정');
    t.add(a.socket, '1', '망원');
    expect(
      a.sent.filter((e) => e.ev === 'location-candidate-replaced'),
    ).toEqual([]);
    expect(t.service.getCandidates(t.R)).toHaveLength(2);
  });

  it('세 번째를 넣으면 마지막 후보를 바꾸고 넣은 사람에게만 알린다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    t.add(a.socket, '1', '합정');
    t.add(a.socket, '1', '망원');
    const mangwon = t.service
      .getCandidates(t.R)
      .find((c) => c.placeName === '망원')!;
    t.add(b.socket, '2', '연남');
    t.add(a.socket, '1', '상수');

    const notices = a.sent.filter(
      (e) => e.ev === 'location-candidate-replaced',
    );
    expect(notices).toEqual([
      {
        ev: 'location-candidate-replaced',
        payload: {
          removedCandidateId: mangwon.id,
          removedPlaceName: '망원',
          placeName: '상수',
          message: expect.any(String),
        },
      },
    ]);
    expect(b.sent).toEqual([]);
    expect(
      t.service
        .getCandidates(t.R)
        .map((c) => c.placeName)
        .sort(),
    ).toEqual(['상수', '연남', '합정']);
    // 방 전체에는 바뀐 목록이 간다
    const last = t.room
      .filter((e) => e.ev === 'location-candidate-added')
      .pop();
    expect(
      (last!.payload as Array<{ placeName: string }>).map((c) => c.placeName),
    ).not.toContain('망원');
  });
});

describe('add-location-candidate 입력 모양', () => {
  it('화면처럼 id 없이 보내면 서버가 id 를 만들고, 주소가 없으면 빈 문자열로 둔다', () => {
    const t = setup();
    const a = t.client('s1');
    const handlers = new LocationHandlers(quiet as never, t.service);
    handlers.server = { to: () => ({ emit: () => {} }) } as unknown as Server;
    // 지도에서 고른 위치: LocationSelectionPage 가 보내는 값 그대로(id 없음, 주소 없음)
    handlers.handleAddLocationCandidate(
      a.socket,
      { placeName: '지도에서 고른 위치', lat: 37.55, lng: 126.92 },
      t.R,
      { userId: '1', username: '1', role: 'ROLE_MEMBER' },
    );
    const [c] = t.service.getCandidates(t.R);
    expect(typeof c.id).toBe('string');
    expect(c.id.length).toBeGreaterThan(0);
    expect(c).toMatchObject({
      placeName: '지도에서 고른 위치',
      lat: 37.55,
      lng: 126.92,
      address: '',
    });
  });
});

/** #153: 같은 장소를 여러 명이 넣어도 후보는 하나 */
describe('같은 장소 후보 묶기', () => {
  const addAt = (
    t: ReturnType<typeof setup>,
    c: Socket,
    userId: string,
    p: { placeName: string; lat: number; lng: number; address: string },
  ) =>
    // setup 의 add 는 좌표가 고정이라 좌표를 받는 addRaw 를 쓴다
    t.addRaw(c, userId, p);

  it('다른 사람이 같은 장소를 넣으면 새 후보를 만들지 않고 넣은 사람에게만 알린다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    const guri = {
      placeName: '구리역 8호선',
      lat: 37.6034,
      lng: 127.1436,
      address: '경기 구리시 건원대로 10',
    };
    addAt(t, a.socket, '1', guri);
    const roomEventsBefore = t.room.length;
    addAt(t, b.socket, '2', { ...guri });

    expect(t.service.getCandidates(t.R)).toHaveLength(1);
    expect(
      b.sent.find((e) => e.ev === 'location-candidate-duplicate'),
    ).toMatchObject({
      payload: {
        placeName: '구리역 8호선',
        message: expect.stringContaining('이미 후보에 있는 장소예요'),
      },
    });
    // 방 전체에는 다시 보내지 않는다
    expect(t.room.length).toBe(roomEventsBefore);
    expect(
      a.sent.filter((e) => e.ev === 'location-candidate-duplicate'),
    ).toEqual([]);
  });

  it('지도에서 30m 안을 누르면 같은 장소, 같은 건물의 다른 가게나 먼 곳은 다른 장소', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    const spot = {
      placeName: '경기 구리시 건원대로 10',
      lat: 37.6034,
      lng: 127.1436,
      address: '경기 구리시 건원대로 10',
    };
    addAt(t, a.socket, '1', spot);
    // 10m 쯤 옆을 눌렀다
    addAt(t, b.socket, '2', { ...spot, lat: 37.60349 });
    expect(t.service.getCandidates(t.R)).toHaveLength(1);
    // 같은 건물(같은 주소)의 다른 가게
    addAt(t, b.socket, '2', { ...spot, placeName: '구리 카페' });
    expect(t.service.getCandidates(t.R)).toHaveLength(2);
  });

  it('주소를 못 찾은 지도 위치끼리는 멀면 따로 둔다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    const unknown = { placeName: '지도에서 고른 위치', address: '' };
    addAt(t, a.socket, '1', { ...unknown, lat: 37.5, lng: 127.0 });
    addAt(t, b.socket, '2', { ...unknown, lat: 35.1, lng: 129.0 });
    expect(t.service.getCandidates(t.R)).toHaveLength(2);
    addAt(t, b.socket, '2', { ...unknown, lat: 37.50005, lng: 127.0 });
    expect(t.service.getCandidates(t.R)).toHaveLength(2);
  });

  it('이미 있는 장소를 넣은 것은 1인 2개 한도에 세지 않는다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    t.add(a.socket, '1', '합정');
    t.add(b.socket, '2', '망원');
    t.add(b.socket, '2', '연남');
    t.add(b.socket, '2', '합정');
    expect(
      b.sent.filter((e) => e.ev === 'location-candidate-replaced'),
    ).toEqual([]);
    expect(
      t.service
        .getCandidates(t.R)
        .map((c) => c.placeName)
        .sort(),
    ).toEqual(['망원', '연남', '합정'].sort());
  });

  it('이름 공백 차이는 같은 이름으로 본다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    addAt(t, a.socket, '1', {
      placeName: '구리역  8호선',
      lat: 1,
      lng: 2,
      address: '',
    });
    addAt(t, b.socket, '2', {
      placeName: ' 구리역 8호선',
      lat: 1,
      lng: 2,
      address: '',
    });
    expect(t.service.getCandidates(t.R)).toHaveLength(1);
  });
});
