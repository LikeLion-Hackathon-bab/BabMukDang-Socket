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
}
