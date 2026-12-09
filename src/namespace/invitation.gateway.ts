import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { Inject } from '@nestjs/common';
import { Socket, Server } from 'socket.io';
import { socketAllowRequest, socketCorsOrigin } from 'src/cors-origins';
import {
  validDates,
  validTimes,
  WS_MAX_BUFFER,
} from 'src/domain/common/ws-payload';
import { InvitationStageMap } from 'src/domain/common/types/stage';
import { WsRoom, WsUser } from 'src/domain/common/websoket.decorator';
import type { UserInfo } from 'src/domain/common/types';
import { DateHandlers } from 'src/domain/date';
import { TimeHandlers } from 'src/domain/time';
import type { DatePickDto } from 'src/domain/date/dto';
import type { TimePickDto } from 'src/domain/time/dto';
import { RoomNamespaceGateway } from './room-namespace.gateway';

/** 초대 방: 대기 → 날짜 → 시간 → 장소 → 장소 투표 → 메뉴 제외 → 메뉴 → 식당 */
@WebSocketGateway({
  namespace: '/invitation',
  cors: {
    origin: socketCorsOrigin,
    methods: ['GET', 'POST'],
  },
  allowRequest: socketAllowRequest,
  // 메시지 하나의 크기 제한. 기본 1MB 면 큰 메시지 몇 개로 서버 메모리를 크게 잡을 수 있다
  maxHttpBufferSize: WS_MAX_BUFFER,
})
export class InvitationGateway extends RoomNamespaceGateway {
  protected readonly kind = 'invitation';
  protected readonly stageMap = InvitationStageMap;
  // 예전부터 초대방은 들어온 사람에게도 명단을 보냈다. 화면 계약이라 그대로 둔다
  protected readonly echoJoinToSelf = true;

  // 공통 생성자를 그대로 쓰려고 초대방에만 있는 핸들러는 속성으로 받는다
  @Inject(DateHandlers) private readonly date!: DateHandlers;
  @Inject(TimeHandlers) private readonly time!: TimeHandlers;

  protected startAutoProgress(server: Server): void {
    this.room.handleAutoProgressInvitation(server);
  }

  protected bindDomainServers(server: Server): void {
    super.bindDomainServers(server);
    this.date.server = server;
    this.time.server = server;
  }

  // 날짜 선택
  @SubscribeMessage('pick-dates')
  onPickDates(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: DatePickDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectUnlessAllowed(
        client,
        roomId,
        'pick-dates',
        payload,
        validDates(payload) === null,
      )
    )
      return;
    this.date.handlePickDates(client, payload, roomId, userInfo);
  }

  // 시간 선택 (ranges)
  @SubscribeMessage('pick-times')
  onPickTimes(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TimePickDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectUnlessAllowed(
        client,
        roomId,
        'pick-times',
        payload,
        validTimes(payload) === null,
      )
    )
      return;
    this.time.handlePickTimes(client, payload, roomId, userInfo);
  }
}
