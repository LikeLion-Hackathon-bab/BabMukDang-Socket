// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** pick-menu. 화면은 메뉴 이름(label)을 menuId 로 보낸다 */
export interface MenuActionDto {
  menuId: string;
}
