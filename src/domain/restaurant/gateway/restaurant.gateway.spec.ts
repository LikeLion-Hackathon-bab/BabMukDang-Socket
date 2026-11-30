import { RestaurantHandlers } from './restaurant.gateway';

describe('pick-restaurant', () => {
  function setup() {
    const pickRestaurant = jest.fn();
    const roomEmit = jest.fn();
    const handlers = new RestaurantHandlers(
      { log: jest.fn() } as never,
      {
        getRestaurant: (_roomId: string, id: string) =>
          id === 'kakao-1' ? { id: 'kakao-1', name: '국밥집' } : undefined,
        pickRestaurant,
        getRestaurantUserListSerialized: () => [],
      } as never,
    );
    handlers.server = { to: () => ({ emit: roomEmit }) } as never;
    const emit = jest.fn();
    const pick = (restaurantId: string) =>
      handlers.handlePickRestaurant(
        { emit } as never,
        { restaurantId },
        'announcement:1',
        { userId: '2', username: 'b' } as never,
      );
    return { pickRestaurant, roomEmit, emit, pick };
  }

  it('후보 목록에 있는 식당은 받고 방에 알린다', () => {
    const { pickRestaurant, roomEmit, emit, pick } = setup();
    pick('kakao-1');
    expect(pickRestaurant).toHaveBeenCalledWith(
      'announcement:1',
      '2',
      'kakao-1',
    );
    expect(roomEmit).toHaveBeenCalledWith('restaurant-pick-updated', []);
    expect(emit).not.toHaveBeenCalled();
  });

  it('후보 목록에 없는 식당은 받지 않고 보낸 사람에게만 알린다', () => {
    const { pickRestaurant, roomEmit, emit, pick } = setup();
    pick('kakao-999');
    expect(pickRestaurant).not.toHaveBeenCalled();
    expect(roomEmit).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('action-rejected', {
      reason: 'invalid',
      stage: 'restaurant',
      message: expect.any(String),
    });
  });
});
