import { Injectable } from '@nestjs/common';
import type { ChatMessageDto, ChatSendRequestDto } from '../dto';
import type { UserInfo } from 'src/domain/common/types';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { RoomStoreService } from 'src/domain/room/services/room.service';
import { Socket } from 'socket.io';
import { randomUUID } from 'node:crypto';

@Injectable()
export class ChatHandlers {
  constructor(
    private readonly logger: WsLogger,
    private readonly roomService: RoomStoreService,
  ) {}
  /**
   * 채팅 저장·방송. 결과를 ack 로 돌려준다(Socket.IO 콜백을 넘긴 화면만 받는다).
   * 같은 사람이 같은 clientMessageId 로 다시 보내면(ack 를 못 받아 재전송) 저장·방송하지 않고 처음 결과를 준다.
   */
  handleChatMessage(
    client: Socket,
    payload: ChatSendRequestDto,
    roomId: string,
    userInfo: UserInfo,
  ): ChatAck {
    const { text, clientMessageId } = payload;
    if (clientMessageId) {
      const sent = this.roomService.findChatByClientId(
        roomId,
        userInfo.userId,
        clientMessageId,
      );
      if (sent) {
        this.logger.debug(
          `Duplicate chat message from ${userInfo.userId} ignored (same clientMessageId)`,
        );
        return ackOf(sent);
      }
    }
    // ChatSendDto를 ChatMessageDto로 변환
    const chatMessage: ChatMessageDto = {
      // 같은 ms 에 온 메시지도 구별되도록(형식 msg_<시각>_<임의값>, 문자열 계약 유지)
      messageId: `msg_${Date.now()}_${randomUUID().slice(0, 8)}`,
      roomId,
      // 이름은 방 명단(Spring 이 방을 만들 때 준 닉네임)을 쓴다. 토큰 이름은 닉네임을 바꾸기 전 값일 수 있다(#154)
      user: {
        userId: userInfo.userId,
        username:
          this.roomService.getParticipants(roomId).get(userInfo.userId)
            ?.username || userInfo.username,
      },
      text,
      createdAt: new Date().toISOString(),
      ...(clientMessageId ? { clientMessageId } : {}),
    };

    this.roomService.addChatMessage(roomId, chatMessage);
    client.to(roomId).emit('chat-message', chatMessage);

    // 채팅 내용은 로그에 남기지 않는다(개인정보). 길이만 남긴다.
    // 사용자 동작마다 남는 줄은 debug 다(운영 기본 LOG_LEVEL=log 에서는 찍지 않는다). 거절·단계 전환은 log 로 둔다
    this.logger.debug(
      `Chat message from ${userInfo.userId} (${text?.length ?? 0} chars)`,
    );
    return ackOf(chatMessage);
  }

  /** chat-sync: afterSeq 다음 메시지를 돌려준다(화면이 번호가 건너뛴 것을 봤을 때) */
  handleChatSync(roomId: string, afterSeq: number) {
    return {
      ok: true as const,
      messages: this.roomService.getChatAfter(roomId, afterSeq),
      lastSeq: this.roomService.getChatSeq(roomId),
    };
  }
}

export type ChatAck = {
  ok: true;
  messageId: string;
  seq?: number;
  createdAt: string;
  clientMessageId?: string;
};

const ackOf = (m: {
  messageId: string;
  seq?: number;
  createdAt: string;
  clientMessageId?: string;
}): ChatAck => ({
  ok: true,
  messageId: m.messageId,
  seq: m.seq,
  createdAt: m.createdAt,
  clientMessageId: m.clientMessageId,
});
