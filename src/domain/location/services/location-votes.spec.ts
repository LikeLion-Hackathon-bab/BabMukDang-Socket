import { RoomStoreService } from 'src/domain/room/services/room.service';
import { LocationService } from './location.service';

const quiet = { log: () => {}, error: () => {}, warn: () => {} };
type Wire = {
  initialState: {
    votes: unknown;
    voteState: unknown;
    candidates: { selectedUsers: string[] }[];
  };
};
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('장소 투표 직렬화', () => {
  function setup() {
    const store = new RoomStoreService(quiet as never, {} as never);
    const loc = new LocationService(store);
    const R = 'announcement:1';
    store.seedFromAnnouncement(R, {
      announcementId: '1',
      location: '마포',
      meetingAt: '2026-12-01T12:00',
      participants: ['1', '2', '3'].map((u) => ({
        userId: u,
        userName: u,
      })) as never,
      recentMenu: [] as never,
    });
    store.setStage(R, 'location');
    loc.addCandidate({
      roomId: R,
      placeName: 'A',
      lat: 1,
      lng: 2,
      address: 'a',
      userId: '1',
    });
    loc.addCandidate({
      roomId: R,
      placeName: 'B',
      lat: 3,
      lng: 4,
      address: 'b',
      userId: '2',
    });
    store.setStage(R, 'location-vote');
    const [a, b] = loc.getCandidates(R);
    loc.voteCandidate(R, a.id, '1');
    loc.voteCandidate(R, a.id, '2');
    loc.voteCandidate(R, b.id, '3');
    return { store, loc, R, a, b };
  }

  it('재접속 초기 상태에서 후보별로 고른 사람이 JSON 뒤에도 남는다', () => {
    const { store, loc, R, a, b } = setup();
    let payload: Wire | undefined;
    (
      store as unknown as { eventEmitter: import('events').EventEmitter }
    ).eventEmitter.on(
      'initial-state-response',
      (p: unknown) => (payload = wire(p as Wire)),
    );
    (
      store as unknown as { eventEmitter: import('events').EventEmitter }
    ).eventEmitter.emit('request-initial-state', {
      roomId: R,
      stage: 'location-vote',
      target: 's',
    });
    expect(payload?.initialState.votes).toEqual({
      [a.id]: ['1', '2'],
      [b.id]: ['3'],
    });
    expect(
      payload?.initialState.candidates.map((c) => c.selectedUsers),
    ).toEqual([['1', '2'], ['3']]);
    void loc;
  });

  it('표를 옮기면 이전 후보에서 빠진다', () => {
    const { loc, R, a, b } = setup();
    loc.voteCandidate(R, b.id, '1');
    expect(
      wire(loc.getCandidatesWithVoters(R)).map((c) => c.selectedUsers),
    ).toEqual([['2'], ['3', '1']]);
    expect(loc.getSerializedVoteStates(R)).toEqual({
      [a.id]: ['2'],
      [b.id]: ['3', '1'],
    });
  });
});
