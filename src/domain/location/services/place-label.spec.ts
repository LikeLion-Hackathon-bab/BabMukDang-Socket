import { RoomStoreService } from 'src/domain/room/services/room.service';
import {
  GENERIC_PLACE_LABEL,
  LocationService,
  POINT_LABEL,
  isGenericPlaceQuery,
  labelOfRef,
} from './location.service';

/**
 * V-06 '식당'처럼 어느 곳인지 알 수 없는 검색어가 약속 장소 이름으로 남던 문제.
 * 카카오 장소 이름은 저장하지 않으므로, 공고 작성자가 적은 만날 곳 근처나 '약속 장소'로 보인다.
 */
const quiet = { log: () => {}, error: () => {}, warn: () => {} };

describe('장소 대체 글자(V-06)', () => {
  it('어느 곳인지 알 수 없는 검색어를 가려낸다', () => {
    for (const q of ['식당', ' 맛집 ', '근처 맛집', '식당 추천', 'Cafe'])
      expect(isGenericPlaceQuery(q)).toBe(true);
    for (const q of ['강남역', '마포 식당', '스시', '', undefined])
      expect(isGenericPlaceQuery(q)).toBe(false);
  });

  it('구체적인 검색어는 그대로, 점은 지도에서 고른 위치', () => {
    expect(labelOfRef({ placeId: '1', query: '강남역' }, '역삼')).toBe(
      '강남역',
    );
    expect(labelOfRef({ lat: 37.5, lng: 127 }, '역삼')).toBe(POINT_LABEL);
  });

  it('흔한 말이면 공고에 적은 만날 곳 근처, 없으면 약속 장소', () => {
    expect(labelOfRef({ placeId: '1', query: '식당' }, '역삼역')).toBe(
      '역삼역 근처',
    );
    expect(labelOfRef({ placeId: '1', query: '맛집' })).toBe(
      GENERIC_PLACE_LABEL,
    );
    expect(labelOfRef({ placeId: '1', query: '식당' }, '맛집')).toBe(
      GENERIC_PLACE_LABEL,
    );
  });

  it('후보를 넣을 때 방의 만날 곳으로 대체 글자를 만든다', () => {
    const store = new RoomStoreService(quiet as never, {} as never);
    const svc = new LocationService(store);
    const roomId = 'announcement:61';
    store.ensureRoom(roomId);
    store.getRoom(roomId)!.locationInitial = '마포';
    store.setStage(roomId, 'location');
    svc.addCandidate({
      roomId,
      userId: '1',
      ref: { placeId: '9', query: '식당' },
    });
    const [c] = svc.getCandidates(roomId);
    expect(c.label).toBe('마포 근처');
    // 다시 찾을 조건(검색어)은 그대로 둔다
    expect(c.ref.query).toBe('식당');
  });
});
