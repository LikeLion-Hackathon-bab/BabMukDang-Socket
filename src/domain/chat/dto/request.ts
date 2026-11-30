// 화면이 보내는 값의 모양. 실제 검사는 src/domain/common/ws-payload.ts 가 한다

/** chat-message */
export interface ChatSendRequestDto {
  text: string;
  /** 화면이 붙이는 메시지 id(재전송해도 같은 값). 없으면 예전처럼 매번 새 메시지 */
  clientMessageId?: string;
}
