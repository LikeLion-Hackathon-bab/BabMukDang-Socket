import { WebSocketGateway } from '@nestjs/websockets';
import { Server } from 'socket.io';
import { socketAllowRequest, socketCorsOrigin } from 'src/cors-origins';
import { WS_MAX_BUFFER } from 'src/domain/common/ws-payload';
import { AnnouncementStageMap } from 'src/domain/common/types/stage';
import { RoomNamespaceGateway } from './room-namespace.gateway';

/** 공고 방: 대기 → 장소 → 장소 투표 → 메뉴 제외 → 메뉴 → 식당 */
@WebSocketGateway({
  namespace: '/announcement',
  cors: {
    origin: socketCorsOrigin,
    methods: ['GET', 'POST'],
  },
  allowRequest: socketAllowRequest,
  // 메시지 하나의 크기 제한. 기본 1MB 면 큰 메시지 몇 개로 서버 메모리를 크게 잡을 수 있다
  maxHttpBufferSize: WS_MAX_BUFFER,
})
export class AnnouncementGateway extends RoomNamespaceGateway {
  protected readonly kind = 'announcement';
  protected readonly stageMap = AnnouncementStageMap;
  protected readonly echoJoinToSelf = false;

  protected startAutoProgress(server: Server): void {
    this.room.handleAutoProgressAnnouncement(server);
  }

  /** 공고에 적힌 장소·시각을 화면 처음 상태로 보낸다 */
  protected initialStateExtras(roomId: string): Record<string, unknown> {
    const room = this.roomService.getRoom(roomId);
    return {
      locationInitial: room?.locationInitial,
      meetingAt: room?.meetingAt,
    };
  }
}
