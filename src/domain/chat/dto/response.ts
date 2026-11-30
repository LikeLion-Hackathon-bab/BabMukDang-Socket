import type { UserDto } from 'src/domain/common/types';

/** chat-message·chat-messages 로 보내는 채팅 한 줄 */
export interface ChatMessageDto {
  messageId: string;
  roomId: string;
  user: UserDto;
  text?: string;
  imageUrl?: string;
  createdAt: string;
  updatedAt?: string;
  isEdited?: boolean;
  isDeleted?: boolean;
  /** 방 안 메시지 번호(1부터 1씩) */
  seq?: number;
  /** 보낸 화면이 붙인 id */
  clientMessageId?: string;
}
