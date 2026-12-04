import { Id } from 'src/domain/common/types';
import type { PlaceRef } from 'src/domain/common/place-ref';

/**
 * 식당 고르기 단계 상태(#176). 카카오 검색 결과(이름·주소·좌표·전화)는 두지 않는다.
 * 후보 id 와 순서만 두고, 상태를 줄 때마다 같은 조건으로 다시 검색해 채운다.
 */
export interface RestaurantStore {
  /** 후보 카카오 장소 id. 화면에 보이는 순서 */
  candidateIds: string[];
  /** 맨 앞에 둔 약속 장소 식당의 카카오 id */
  pinnedId?: string;
  restaurantUserList: Map<Id, Id>; // userId -> restaurantId
  votingDeadline?: number; // 투표 마감 시간 (timestamp)
  /** 약속 장소 식당만 두고 주변 검색이 실패했다. 다음 요청 때 다시 찾는다 */
  searchPending?: boolean;
  /**
   * 사람들이 직접 적은 식당 이름(후보 id → 이름). 확정하면 밥약 카드·알림에 이 이름을 쓴다.
   * 사용자 입력이라 저장할 수 있다. 카카오 이름을 미리 채우지 않는다
   */
  names?: Record<string, string>;
}

/** 화면에 보내는 식당 후보. 카카오 검색 결과를 그대로 싣고 저장하지 않는다 */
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

/**
 * 확정한 식당(#176). 이름 대신 장소 참조와 대체 글자만 둔다.
 * 화면은 ref 로 이름·지도를 찾고, 못 찾으면 label 과 카카오맵 링크를 보인다.
 */
export interface FinalRestaurant {
  /** 카카오 장소 id. Spring 409 로 이름만 받은 옛 값이면 빈 문자열 */
  id: string;
  /** '{메뉴} 식당'. 약속 장소 식당이면 장소 후보의 label */
  label: string;
  ref?: PlaceRef;
  pinned?: boolean;
}
