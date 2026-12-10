import type { Server, Socket } from 'socket.io';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { LocationService } from '../services/location.service';
import { LocationHandlers } from './location.gateway';

/** F48: 장소 후보 1인 2개 한도를 넘으면 넣은 사람에게만 알린다 (#54) */
const quiet = {
  log: () => {},
  debug: () => {},
  error: () => {},
  warn: () => {},
};

function setup() {
  const store = new RoomStoreService(quiet as never);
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
  // 이름마다 다른 카카오 id 를 준다. 같은 이름은 같은 장소
  const ids = new Map<string, string>();
  const idOf = (name: string) => {
    if (!ids.has(name)) ids.set(name, String(ids.size + 100));
    return ids.get(name)!;
  };
  const add = (c: Socket, userId: string, name: string) =>
    handlers.handleAddLocationCandidate(
      c,
      { ref: { placeId: idOf(name), query: name } },
      R,
      { userId, username: userId } as never,
    );
  const addRaw = (c: Socket, userId: string, p: unknown) =>
    handlers.handleAddLocationCandidate(c, p as never, R, {
      userId,
      username: userId,
    } as never);
  return { service, R, room, client, add, addRaw };
}

const labels = (list: Array<{ label: string }>) =>
  list.map((c) => c.label).sort();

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
      .find((c) => c.label === '망원')!;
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
          removedLabel: '망원',
          message: expect.any(String),
        },
      },
    ]);
    expect(b.sent).toEqual([]);
    expect(labels(t.service.getCandidates(t.R))).toEqual([
      '상수',
      '연남',
      '합정',
    ]);
    // 방 전체에는 바뀐 목록이 간다
    const last = t.room
      .filter((e) => e.ev === 'location-candidate-added')
      .pop();
    expect(labels(last!.payload as Array<{ label: string }>)).not.toContain(
      '망원',
    );
  });
});

describe('add-location-candidate 입력 모양(#176)', () => {
  it('지도에서 찍은 점은 점만 두고, 서버가 id 를 만든다', () => {
    const t = setup();
    const a = t.client('s1');
    t.addRaw(a.socket, '1', { ref: { lat: 37.55, lng: 126.92 } });
    const [c] = t.service.getCandidates(t.R);
    expect(typeof c.id).toBe('string');
    expect(c.id.length).toBeGreaterThan(0);
    expect(c).toMatchObject({
      label: '지도에서 고른 위치',
      ref: { lat: 37.55, lng: 126.92 },
    });
  });

  it('카카오 이름·주소·좌표를 같이 보내도 저장하지 않는다', () => {
    const t = setup();
    const a = t.client('s1');
    t.addRaw(a.socket, '1', {
      ref: {
        placeId: '7',
        placeUrl: 'http://place.map.kakao.com/7',
        query: '구리역',
        near: { query: '마포' },
        placeName: '구리역 8호선',
        x: '127',
      },
      placeName: '구리역 8호선',
      lat: 37.6,
      lng: 127.1,
      address: '경기 구리시',
    });
    const [c] = t.service.getCandidates(t.R);
    const json = JSON.stringify(c);
    expect(json).not.toContain('구리역 8호선');
    expect(json).not.toContain('경기 구리시');
    expect(c.ref).toEqual({
      placeId: '7',
      placeUrl: 'http://place.map.kakao.com/7',
      query: '구리역',
      near: { query: '마포' },
    });
  });

  it('장소 참조가 없으면 받지 않는다', () => {
    const t = setup();
    const a = t.client('s1');
    t.addRaw(a.socket, '1', { placeName: '합정', lat: 1, lng: 2 });
    expect(t.service.getCandidates(t.R)).toHaveLength(0);
    expect(a.sent.map((e) => e.ev)).toEqual(['action-rejected']);
  });
});

/** #153: 같은 장소를 여러 명이 넣어도 후보는 하나 */
describe('같은 장소 후보 묶기', () => {
  it('다른 사람이 같은 장소를 넣으면 새 후보를 만들지 않고 넣은 사람에게만 알린다', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    t.add(a.socket, '1', '구리역');
    const roomEventsBefore = t.room.length;
    t.add(b.socket, '2', '구리역');

    expect(t.service.getCandidates(t.R)).toHaveLength(1);
    expect(
      b.sent.find((e) => e.ev === 'location-candidate-duplicate'),
    ).toMatchObject({
      payload: {
        label: '구리역',
        message: expect.stringContaining('이미 후보에 있는 장소예요'),
      },
    });
    // 방 전체에는 다시 보내지 않는다
    expect(t.room.length).toBe(roomEventsBefore);
    expect(
      a.sent.filter((e) => e.ev === 'location-candidate-duplicate'),
    ).toEqual([]);
  });

  it('지도에서 30m 안을 누르면 같은 장소, 먼 곳은 다른 장소', () => {
    const t = setup();
    const a = t.client('s1');
    const b = t.client('s2');
    t.addRaw(a.socket, '1', { ref: { lat: 37.6034, lng: 127.1436 } });
    // 10m 쯤 옆을 눌렀다
    t.addRaw(b.socket, '2', { ref: { lat: 37.60349, lng: 127.1436 } });
    expect(t.service.getCandidates(t.R)).toHaveLength(1);
    t.addRaw(b.socket, '2', { ref: { lat: 35.1, lng: 129.0 } });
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
    expect(labels(t.service.getCandidates(t.R))).toEqual(
      ['망원', '연남', '합정'].sort(),
    );
  });
});
