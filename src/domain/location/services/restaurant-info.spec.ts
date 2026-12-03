import {
  LocationService,
  placeTypeOfPayload,
  POINT_LABEL,
} from './location.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { serializeRoom } from 'src/domain/room/persistence/room-snapshot.codec';

const kakaoRef = { placeId: '12345', query: '스시' };

describe('장소 후보의 식당 종류(placeTypeOfPayload)', () => {
  it('식당이면 우리 식당 종류만 남기고 분류 원문은 버린다', () => {
    const type = placeTypeOfPayload(
      {
        categoryName: '음식점 > 일식 > 초밥,롤',
        categoryGroupCode: 'FD6',
      },
      kakaoRef,
    );
    expect(type).toEqual({ key: 'sushi', label: '초밥·롤' });
    expect(JSON.stringify(type)).not.toContain('음식점');
  });

  it('지하철역·지도에서 찍은 점·옛 화면은 종류가 없다', () => {
    expect(
      placeTypeOfPayload(
        {
          categoryName: '교통,수송 > 지하철,전철 > 수도권2호선',
          categoryGroupCode: 'SW8',
        },
        kakaoRef,
      ),
    ).toBeUndefined();
    // 카카오 id 가 없는 점은 식당으로 보지 않는다
    expect(
      placeTypeOfPayload(
        { categoryName: '음식점 > 한식', categoryGroupCode: 'FD6' },
        { lat: 37, lng: 127 },
      ),
    ).toBeUndefined();
    expect(placeTypeOfPayload(undefined, kakaoRef)).toBeUndefined();
  });

  it('너무 긴 분류는 받지 않는다', () => {
    expect(
      placeTypeOfPayload(
        {
          categoryName: '음식점 > ' + '가'.repeat(200),
          categoryGroupCode: 'X'.repeat(20),
        },
        kakaoRef,
      ),
    ).toBeUndefined();
  });
});

describe('장소 후보 저장(#176)', () => {
  const quiet = { log: () => {}, error: () => {}, warn: () => {} };
  function setup() {
    const store = new RoomStoreService(quiet as never, {} as never);
    const svc = new LocationService(store);
    const roomId = 'announcement:7';
    store.ensureRoom(roomId);
    store.setStage(roomId, 'location');
    return { store, svc, roomId };
  }

  it('후보에는 장소 참조·대체 글자·식당 종류만 두고 카카오 이름·주소·좌표는 없다', () => {
    const { store, svc, roomId } = setup();
    svc.addCandidate({
      roomId,
      userId: '1',
      ref: {
        placeId: '9',
        placeUrl: 'http://place.map.kakao.com/9',
        query: '스시',
        near: { query: '마포' },
      },
      placeType: { key: 'sushi', label: '초밥·롤' },
    });
    svc.addCandidate({ roomId, userId: '2', ref: { lat: 37.5, lng: 127 } });
    const [a, b] = svc.getCandidates(roomId);
    expect(a).toMatchObject({ label: '스시', placeType: { key: 'sushi' } });
    expect(Object.keys(a).sort()).toEqual(
      ['id', 'label', 'placeType', 'ref', 'userId'].sort(),
    );
    expect(b.label).toBe(POINT_LABEL);
    const json = serializeRoom(store.getRoom(roomId)!);
    for (const key of ['placeName', 'address', 'place_name', 'phone'])
      expect(json).not.toContain(key);
  });

  it('같은 카카오 id 나 30m 안의 점은 새 후보를 만들지 않는다', () => {
    const { svc, roomId } = setup();
    svc.addCandidate({
      roomId,
      userId: '1',
      ref: { placeId: '9', query: 'a' },
    });
    expect(
      svc.addCandidate({
        roomId,
        userId: '2',
        ref: { placeId: '9', query: 'b' },
      }).duplicateOf,
    ).toBeDefined();
    svc.addCandidate({ roomId, userId: '1', ref: { lat: 37.5, lng: 127 } });
    expect(
      svc.addCandidate({
        roomId,
        userId: '2',
        ref: { lat: 37.50001, lng: 127.00001 },
      }).duplicateOf,
    ).toBeDefined();
    expect(svc.getCandidates(roomId)).toHaveLength(2);
  });
});
