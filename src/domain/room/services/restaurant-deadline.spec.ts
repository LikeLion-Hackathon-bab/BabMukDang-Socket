import {
  pickRestaurantByDeadline,
  restaurantDeadlineMessage,
  seededIndex,
} from './stage-outcome';
import type { RoomStore } from '../types/room.type';

/**
 * C-02 마지막(식당) 단계에서 준비하지 않은 사람이 모두를 막지 않게: 유예 뒤 정할 식당
 * - 모든 표로 가장 많은 후보, 같으면 준비한 사람 표, 그래도 같으면 방 id 로 정한 무작위
 * - 표가 하나도 없으면 정하지 않는다
 */
function room(picks: Array<[string, string]>, candidates = ['A', 'B', 'C']) {
  return {
    roomId: 'announcement:9',
    restaurant: {
      candidateIds: candidates,
      restaurantUserList: new Map(picks),
    },
  } as unknown as RoomStore;
}

describe('pickRestaurantByDeadline (C-02)', () => {
  it('표가 없으면 정하지 않는다', () => {
    expect(pickRestaurantByDeadline(room([]), ['1'])).toBeUndefined();
    expect(
      pickRestaurantByDeadline({ roomId: 'x' } as unknown as RoomStore, []),
    ).toBeUndefined();
  });

  it('가장 많이 고른 식당을 고른다', () => {
    expect(
      pickRestaurantByDeadline(
        room([
          ['1', 'B'],
          ['2', 'B'],
          ['3', 'A'],
        ]),
        ['3'],
      ),
    ).toEqual({ id: 'B', decidedBy: 'most-available' });
  });

  it('동점이면 준비한 사람이 고른 식당', () => {
    expect(
      pickRestaurantByDeadline(
        room([
          ['1', 'A'],
          ['2', 'B'],
        ]),
        ['2'],
      ),
    ).toEqual({ id: 'B', decidedBy: 'most-available' });
  });

  it('준비한 사람 표로도 같으면 방마다 같은 무작위', () => {
    const r = room([
      ['1', 'A'],
      ['2', 'B'],
    ]);
    const picked = pickRestaurantByDeadline(r, []);
    expect(picked?.decidedBy).toBe('tie-random');
    expect(picked?.id).toBe(
      ['A', 'B'][seededIndex('announcement:9:restaurant', 2)],
    );
  });

  it('후보에서 빠진 식당 표는 세지 않는다', () => {
    expect(
      pickRestaurantByDeadline(
        room(
          [
            ['1', 'Z'],
            ['2', 'Z'],
            ['3', 'A'],
          ],
          ['A'],
        ),
        [],
      ),
    ).toEqual({ id: 'A', decidedBy: 'most-available' });
  });

  it('알림 문구', () => {
    expect(restaurantDeadlineMessage('most-available', '김치찌개 식당')).toBe(
      '시간이 지나 준비한 사람 기준으로 식당(김치찌개 식당)을 정했어요.',
    );
    expect(restaurantDeadlineMessage('tie-random', '김치찌개 식당')).toContain(
      '동점 식당 중 하나',
    );
  });
});
