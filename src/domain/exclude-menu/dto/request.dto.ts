// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** exclude-menu. code·label 말고는 저장하지 않는다 */
export interface ExcludeMenuDto {
  code: string;
  label: string;
}
