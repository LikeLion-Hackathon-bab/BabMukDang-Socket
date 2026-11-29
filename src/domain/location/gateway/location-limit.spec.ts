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
  return { service, R, room, client, add };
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
