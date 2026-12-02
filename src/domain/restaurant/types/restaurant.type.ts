import { Id } from 'src/domain/common/types';

export interface RestaurantStore {
  initialRestaurants: Restaurant[];
  restaurantUserList: Map<Id, Id>; // userId -> restaurantId
  // sortBy: 'DIST' | 'POPULAR' | 'RATING' | 'PRICE' | 'OPEN_NOW';
  // filters?: { categories?: string[]; priceLevels?: number[] };
  votingDeadline?: number; // 투표 마감 시간 (timestamp)
  /** 약속 장소 식당만 두고 주변 검색이 실패했다. 다음 요청 때 다시 찾는다 */
  searchPending?: boolean;
}

export interface Restaurant {
  id: Id;
  name: string;
  category?: string;
  address?: string;
  phone?: string;
  lat: number;
  lng: number;
  /** 약속 장소로 고른 식당이라 맨 앞에 둔 후보 */
  pinned?: boolean;
}
