import type { FinalState } from '../types/room.type';
import {
  adoptLocation,
  adoptMeetingAt,
  adoptRestaurant,
  pinSent,
  snapshotSent,
} from './meeting-result';

const blank = (over: Partial<FinalState> = {}): FinalState => ({
  location: undefined,
  excludeMenu: undefined,
  menu: undefined,
  restaurant: undefined,
  date: '',
  time: '',
  ...over,
});
const sushiRef = { placeId: '9', query: '초밥' };

describe('보낸 값으로 고정(snapshotSent·pinSent)', () => {
  it('기다리는 동안 안 바뀌었으면 false', () => {
    const final = blank({ date: '2026-12-08', time: '12:00–13:00' });
    const sent = snapshotSent(final, ['date', 'time']);
    expect(pinSent(final, sent)).toBe(false);
    expect(final).toMatchObject({ date: '2026-12-08', time: '12:00–13:00' });
  });

  it('바뀌었으면 보낸 값으로 되돌리고 true. 떠 둔 값은 복사본이다', () => {
    const final = blank({
      restaurant: { id: '9', label: '초밥집', ref: sushiRef },
    });
    const sent = snapshotSent(final, ['restaurant']);
    final.restaurant!.label = '다른 집';
    expect(pinSent(final, sent)).toBe(true);
    expect(final.restaurant).toEqual({
      id: '9',
      label: '초밥집',
      ref: sushiRef,
    });
  });
});

describe('409 식당 채택(adoptRestaurant)', () => {
  it('같은 이름·같은 장소 id 면 그대로', () => {
    const final = blank({
      restaurant: { id: '9', label: '초밥집', ref: sushiRef },
    });
    expect(adoptRestaurant(final, '초밥집', sushiRef)).toBe(false);
  });

  it('다르면 저장된 참조로 바꾸고, 참조가 없는 옛 값이면 글자만 둔다', () => {
    const final = blank({ restaurant: { id: '1', label: '국밥집' } });
    expect(adoptRestaurant(final, '초밥집', sushiRef)).toBe(true);
    expect(final.restaurant).toMatchObject({
      id: '9',
      label: '초밥집',
      ref: { placeId: '9' },
    });
    expect(adoptRestaurant(final, '옛 식당', undefined)).toBe(true);
    expect(final.restaurant).toEqual({ id: '', label: '옛 식당' });
  });
});

describe('409 장소 채택(adoptLocation)', () => {
  const station = {
    id: 'c1',
    label: '강남역',
    ref: { placeId: '7', query: '강남역' },
  };

  it('같은 장소 id 의 후보가 있으면 그 후보를 통째로 쓴다', () => {
    const final = blank({
      location: {
        id: 'c2',
        label: '역삼역',
        ref: { placeId: '8', query: '역삼역' },
      },
    });
    expect(
      adoptLocation(final, '강남', { placeId: '7', query: '강남' }, [station]),
    ).toBe(true);
    expect(final.location).toBe(station);
  });

  it('후보가 없으면 저장된 참조, 참조도 없으면 글자를 검색어로', () => {
    const final = blank();
    expect(adoptLocation(final, '강남', { placeId: '7', query: '강남' })).toBe(
      true,
    );
    expect(final.location).toMatchObject({
      id: '',
      label: '강남',
      ref: { placeId: '7' },
    });
    expect(adoptLocation(final, '옛 장소', undefined)).toBe(true);
    expect(final.location).toEqual({
      id: '',
      label: '옛 장소',
      ref: { query: '옛 장소' },
    });
  });

  it('같은 이름·같은 장소 id 면 그대로', () => {
    const final = blank({ location: station });
    expect(
      adoptLocation(final, '강남역', { placeId: '7', query: '강남역' }),
    ).toBe(false);
  });
});

describe('409 시각 채택(adoptMeetingAt)', () => {
  const at = '2026-12-09T12:00:00+09:00';

  it('읽을 수 없는 값이면 그대로', () => {
    const final = blank({ date: '2026-12-08', time: '18:00' });
    expect(adoptMeetingAt(final, 'nope')).toBe(false);
    expect(final).toMatchObject({ date: '2026-12-08', time: '18:00' });
  });

  it('방이 쓰던 날짜 형식을 따르고, 그 시각으로 시작하는 선택지가 있으면 범위로 둔다', () => {
    const iso = blank({ date: '2026-12-08', time: '18:00–19:00' });
    expect(adoptMeetingAt(iso, at, ['18:00–19:00', '12:00–13:00'])).toBe(true);
    expect(iso).toMatchObject({ date: '2026-12-09', time: '12:00–13:00' });
    const dotted = blank({ date: '26. 12. 08', time: '18:00' });
    expect(adoptMeetingAt(dotted, at)).toBe(true);
    expect(dotted).toMatchObject({ date: '26. 12. 09', time: '12:00' });
  });

  it('보낸 시간 범위가 같은 시각으로 시작하면 범위를 그대로 둔다(날짜만 다름)', () => {
    const final = blank({ date: '2026-12-08', time: '12:00–14:00' });
    expect(adoptMeetingAt(final, at, ['12:00–13:00'])).toBe(true);
    expect(final).toMatchObject({ date: '2026-12-09', time: '12:00–14:00' });
  });
});
