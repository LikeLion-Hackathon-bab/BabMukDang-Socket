// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** pick-restaurant */
export interface RestaurantActionDto {
  restaurantId: string;
}

/**
 * name-restaurant(#176): 친구들에게 보일 식당 이름. 사용자가 직접 적는다(카카오 이름을 채워 보내지 않는다).
 * 빈 문자열이면 지운다
 */
export interface NameRestaurantDto {
  restaurantId: string;
  name: string;
}
