// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** pick-restaurant */
export interface RestaurantActionDto {
  restaurantId: string;
}
