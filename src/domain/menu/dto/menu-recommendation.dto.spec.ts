import { RoomStoreService } from 'src/domain/room/services/room.service';
import { MenuService } from '../services/menu.service';
import { readRecommendations } from './menu-recommendation.dto';

describe('추천 AI 응답 읽기', () => {
  it('code·label 이 글자인 항목만 꺼낸다', () => {
    expect(
      readRecommendations({
        recommendations: [
          { code: '05011001', label: '비빔밥', group_score: 0.5 },
          { code: '12345678' },
          { code: 1, label: '숫자 코드' },
          null,
          '문자열',
        ],
      }),
    ).toEqual([{ code: '05011001', label: '비빔밥' }]);
  });

  it('모양이 다르면 빈 배열', () => {
    expect(readRecommendations(null)).toEqual([]);
    expect(readRecommendations('oops')).toEqual([]);
    expect(readRecommendations({ detail: 'Internal Server Error' })).toEqual(
      [],
    );
    expect(readRecommendations({ recommendations: {} })).toEqual([]);
  });

  it('추천 서버가 실패 응답을 주면 본문을 읽지 않고 빈 배열', async () => {
    const store = new RoomStoreService(
      { log: () => {}, error: () => {}, warn: () => {} } as never,
      {} as never,
    );
    store.seedFromAnnouncement('announcement:1', {
      participants: [{ userId: '1', userName: 'a' }],
      recentMenu: [],
    } as never);
    const svc = new MenuService(store);
    const json = jest.fn(() =>
      Promise.resolve({ recommendations: [{ code: '05011001', label: 'x' }] }),
    );
    const original = global.fetch;
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: false, status: 502, json }),
    ) as unknown as typeof fetch;
    try {
      await expect(
        svc.getMenuRecommendation('announcement:1'),
      ).resolves.toEqual([]);
      expect(json).not.toHaveBeenCalled();
    } finally {
      global.fetch = original;
    }
  });
});
