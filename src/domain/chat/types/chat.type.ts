export interface ChatMessage {
  messageId: string;
  roomId: string;
  user: Participant;
  text?: string;
  createdAt: string;
  /** 방 안 메시지 번호(1부터 1씩). 예전 메시지에는 없다 */
  seq?: number;
  /** 보낸 화면이 붙인 id. 같은 사람이 같은 id 로 다시 보내면 새로 저장하지 않는다 */
  clientMessageId?: string;
}

interface Participant {
  userId: string;
  username?: string;
}
