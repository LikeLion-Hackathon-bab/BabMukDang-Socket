import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketServer,
  WebSocketGateway,
} from '@nestjs/websockets';
import { Inject, UseInterceptors } from '@nestjs/common';
import { Socket, Server } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import {
  admitActiveMember,
  closeWhenTokenExpires,
  verifyToken,
  getWsCtx,
  watchMemberStatus,
} from './utils';
import { MemberStatusChecker } from 'src/domain/common/member-status';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { WsErrorInterceptor } from 'src/domain/common/ws-error.interceptor';
import { RoomStoreService } from 'src/domain/room';
import { INVITATION_ROOM_STORE } from './invitation.handlers';
import { ChatHandlers } from 'src/domain/chat';
import { LocationHandlers } from 'src/domain/location';
import { MenuHandlers } from 'src/domain/menu';
import { RestaurantHandlers } from 'src/domain/restaurant';
import { ExcludeMenuHandlers } from 'src/domain/exclude-menu';
import { RoomHandlers } from 'src/domain/room';
import { DateHandlers } from 'src/domain/date';
import { TimeHandlers } from 'src/domain/time';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
} from '@nestjs/websockets';
import { WsRoom, WsUser } from 'src/domain/common/websoket.decorator';
import type { UserInfo } from 'src/domain/common/types';
import type { ChatSendRequestDto } from 'src/domain/chat/dto';
import type { MenuActionDto } from 'src/domain/menu/dto';
import type { ExcludeMenuDto } from 'src/domain/exclude-menu/dto';
import type {
  NameRestaurantDto,
  RestaurantActionDto,
} from 'src/domain/restaurant/dto';
import type {
  AddLocationCandidateDto,
  CandidateIdDto,
} from 'src/domain/location/dto';
import type { DatePickDto } from 'src/domain/date/dto';
import type { TimePickDto } from 'src/domain/time/dto';

import {
  rejectInvalid,
  validBoolean,
  validChatText,
  validDates,
  validId,
  validPlaceRef,
  validMenuItem,
  validTimes,
  seqOf,
  validClientMessageId,
  afterSeqOf,
} from 'src/domain/common/ws-payload';
import { socketAllowRequest, socketCorsOrigin } from 'src/cors-origins';
import { WS_MAX_BUFFER } from 'src/domain/common/ws-payload';
import { InvitationStageMap } from 'src/domain/common/types/stage';
import { WsRateLimiter } from 'src/domain/common/ws-rate-limit';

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
// 전역 APP_INTERCEPTOR 는 게이트웨이에 걸리지 않는다. 처리 중 오류를 action-rejected(server-error)로 보낸다
@UseInterceptors(WsErrorInterceptor)
export class InvitationGateway
  implements
    OnGatewayInit,
    OnGatewayConnection<Socket>,
    OnGatewayDisconnect<Socket>
{
  constructor(
    @Inject(INVITATION_ROOM_STORE)
    private readonly roomService: RoomStoreService,
    private readonly jwtService: JwtService,
    private readonly logger: WsLogger,
    private readonly chat: ChatHandlers,
    private readonly location: LocationHandlers,
    private readonly menu: MenuHandlers,
    private readonly restaurant: RestaurantHandlers,
    private readonly excludeMenu: ExcludeMenuHandlers,
    private readonly room: RoomHandlers,
    private readonly date: DateHandlers,
    private readonly time: TimeHandlers,
    private readonly rateLimiter: WsRateLimiter,
    private readonly memberStatus: MemberStatusChecker,
  ) {
    this.roomService.isInvitation = true;
  }

  @WebSocketServer()
  server: Server;

  // ===== 미들웨어 =====
  afterInit(server: Server) {
    this.server = server;
    // pass scoped server so broadcasting stays within this namespace
    this.room.handleAutoProgressInvitation(this.server);
    this.room.handleRoomLifecycle(this.server);
    this.room.handleInitialStateResponse(this.server);
    this.room.handleFinalStateResponse(this.server);
    this.location.server = this.server;
    // this.chat.server = this.server;
    this.menu.server = this.server;
    this.restaurant.server = this.server;
    this.excludeMenu.server = this.server;
    this.date.server = this.server;
    this.time.server = this.server;
    // RoomHandlers does not hold a global server reference anymore

    server.use((socket: Socket, next) => {
      try {
        // 1) 토큰 검증 (handshake.auth.token 또는 Authorization 헤더)
        const auth = socket.handshake.auth as Record<string, unknown>;
        const token = typeof auth?.token === 'string' ? auth.token : undefined;

        if (!token) return next(new Error('Unauthorized: token missing'));

        const userInfo = verifyToken(token, this.jwtService);
        closeWhenTokenExpires(socket, userInfo.exp);
        // 2) roomId 확보 (없으면 참여 중인 방을 자동 탐색)
        let rawRoomId = socket.handshake.query.roomId as string | undefined;

        // 3) (선택) 방 멤버십/권한 검증
        // const ok = await this.roomService.canJoin(roomId, payload.sub);
        // if (!ok) return next(new Error('Forbidden: not a room member'));

        // 4) socket.data에 “표준 위치”로 저장 (타이핑된 접근)
        const data = socket.data as {
          userId?: string;
          username?: string;
          roomId?: string;
        };
        data.userId = userInfo.sub;
        data.username = userInfo.username;
        // Namespace-scoped room id to isolate store/state between gateways
        if (!rawRoomId) {
          const allRooms = this.roomService.getAllRooms();
          for (const [rid] of allRooms.entries()) {
            if (!rid.startsWith('invitation:')) continue;
            if (this.roomService.canJoin(rid, data.userId)) {
              rawRoomId = rid.split(':')[1];
              break;
            }
          }
        }
        if (!rawRoomId) return next(new Error('No room found for this user'));
        const roomId = `invitation:${rawRoomId}`;

        // 4) 방 참여 검증(복원 대기 중이면 스냅샷 확인, 끝난 방이면 room-finished) 후 join
        // 정지·탈퇴·모든 기기 로그아웃한 회원은 토큰이 살아 있어도 받지 않는다(Spring 에 확인)
        void admitActiveMember(
          this.memberStatus,
          token,
          this.roomService,
          socket,
          roomId,
          data.userId,
          next,
        );
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        this.logger.error(`Token verification failed: ${errorMessage}`);
        next(new Error('Unauthorized: invalid token'));
      }
    });
  }

  // ===== 연결 핸들러 =====
  handleConnection(client: Socket) {
    try {
      const { userInfo, roomId } = getWsCtx(client);

      // 사용자를 방에 추가
      if (userInfo && userInfo.userId && roomId) {
        // 아무도 안 보는 방을 정리할 때 쓴다(cleanupInactiveRooms)
        this.roomService.noteConnected(roomId);
        (client.data as { counted?: boolean }).counted = true;
        // 채팅·투표를 끝없이 보내지 못하게 한다. 넘치면 보낸 사람에게 action-rejected(rate-limited)
        this.rateLimiter.attach(
          client,
          () => this.roomService.getStage(roomId),
          this.logger,
        );
        // 붙어 있는 동안 정지·로그아웃되면 끊는다
        watchMemberStatus(client, this.memberStatus);
        // 채팅 메시지 전송
        const chatMessages = this.roomService.getChatMessages(roomId);
        client.emit('chat-messages', chatMessages);
        // 이 서버는 채팅 ack·재전송 중복 방지를 한다. 화면은 이걸 받은 뒤에만 같은 id 로 다시 보낸다
        client.emit('chat-features', {
          ack: true,
          lastSeq: this.roomService.getChatSeq(roomId),
        });
        // 아무도 없어서 멈췄던 마감 타이머를 다시 건다(남은 사람에게도 알린다)
        this.room.resumeTimerOnConnect(this.server, roomId);
        client.emit('stage-changed', {
          stage: this.roomService.getStage(roomId),
          updatedAt: Date.now(),
          ...this.room.stageClock(roomId),
        });
        client.emit('initial-state-response', {
          participants: Array.from(
            this.roomService.getParticipants(roomId).values(),
          ),
        });
        client.emit('room-assigned', { roomId: roomId.split(':')[1] });
        // 초대방도 재접속 때 지금까지의 확정값을 보낸다(재리뷰 q3 §4: 전에는 보내지 않아 태그가 비었다)
        client.emit('final-state-response', {
          roomId,
          finalState: this.roomService.getFinalState(roomId),
        });
        // 공고방과 같이 재접속 때 준비 상태를 맞춘다(S5)
        this.room.syncReadyOnReconnect(
          this.server,
          client,
          roomId,
          userInfo.userId,
        );
        // 현재 단계 상태는 들어온 사람에게만 보낸다(남은 사람 화면은 이미 최신이다)
        this.roomService.getStageState(roomId, client.id);
        // 방 참여 이벤트 발생
        this.server
          .to(roomId)
          .emit(
            'join-room',
            Array.from(this.roomService.getParticipants(roomId).values()),
          );
        const bound = this.logger.bind({
          ns: client.nsp?.name,
          event: 'connection',
          sid: client.id,
          roomId,
          userId: userInfo.userId,
          gateway: 'InvitationGateway',
          handler: 'handleConnection',
        });
        bound.log(
          `User ${userInfo.username} (${userInfo.userId}) joined room ${roomId}`,
        );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      this.logger.error(`Connection handling failed: ${errorMessage}`);
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket) {
    const { userInfo, roomId } = getWsCtx(client);
    const bound = this.logger.bind({
      ns: client.nsp?.name,
      event: 'disconnect',
      sid: client.id,
      roomId,
      userId: userInfo?.userId,
      gateway: 'InvitationGateway',
      handler: 'handleDisconnect',
    });
    bound.log(`Client disconnected: ${client.id}`);
    const data = client.data as { counted?: boolean } | undefined;
    if (roomId && data?.counted) {
      data.counted = false;
      this.roomService.noteDisconnected(roomId);
    }
    if (userInfo.userId && roomId) {
      this.server
        .to(roomId)
        .emit(
          'leave-room',
          Array.from(this.roomService.getParticipants(roomId).values()),
        );
    }
  }

  @SubscribeMessage('ready-state')
  onReadyState(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { isReady: boolean; stageSeq?: number },
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        validBoolean(payload, 'isReady') === null,
      )
    )
      return;
    return this.room.handleReadyState(
      client,
      { isReady: payload.isReady, stageSeq: seqOf(payload) },
      roomId,
      userInfo,
    );
  }

  /** 지금 단계 마감을 한 번(1분) 늘린다 */
  @SubscribeMessage('extend-stage')
  onExtendStage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { stageSeq?: number } | undefined,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    return this.room.handleExtendStage(
      this.server,
      client,
      roomId,
      userInfo,
      seqOf(payload),
    );
  }

  /** 메뉴 단계에서 AI 메뉴를 다시 추천받는다(#155) */
  @SubscribeMessage('reroll-menu')
  onRerollMenu(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { stageSeq?: number } | undefined,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    return this.room.handleRerollMenu(
      this.server,
      client,
      roomId,
      userInfo,
      seqOf(payload),
    );
  }

  /** 확정 전에 앞 단계(장소 투표·메뉴 등)로 돌아가 다시 고른다 */
  @SubscribeMessage('recoordinate')
  onRecoordinate(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: { stage?: string; stageSeq?: number } | undefined,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    return this.room.handleRecoordinate(
      this.server,
      client,
      roomId,
      userInfo,
      { stage: payload?.stage, stageSeq: seqOf(payload) },
      InvitationStageMap,
    );
  }

  /** 화면이 단계 번호가 건너뛴 것을 보면 지금 방 상태를 다시 받는다 */
  @SubscribeMessage('sync-room')
  onSyncRoom(@ConnectedSocket() client: Socket, @WsRoom() roomId: string) {
    this.room.sendRoomSnapshot(client, roomId);
  }

  // ===== Event routing to domain handlers =====
  // 날짜 선택
  @SubscribeMessage('pick-dates')
  onPickDates(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: DatePickDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (this.rejectIfInvalid(client, roomId, validDates(payload) === null))
      return;
    if (this.room.rejectIfLocked(client, roomId, 'pick-dates', seqOf(payload)))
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
    if (this.rejectIfInvalid(client, roomId, validTimes(payload) === null))
      return;
    if (this.room.rejectIfLocked(client, roomId, 'pick-times', seqOf(payload)))
      return;
    this.time.handlePickTimes(client, payload, roomId, userInfo);
  }
  @SubscribeMessage('chat-message')
  onChatMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: ChatSendRequestDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    const text = validChatText(payload);
    const clientMessageId = validClientMessageId(payload);
    // 콜백(ack)을 넘긴 화면은 실패도 바로 알 수 있게 {ok:false} 를 받는다
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        text === null || clientMessageId === null,
      )
    )
      return { ok: false, reason: 'invalid' };
    return this.chat.handleChatMessage(
      client,
      { text: text!, clientMessageId: clientMessageId || undefined },
      roomId,
      userInfo,
    );
  }

  /** 채팅 번호가 건너뛴 화면이 afterSeq 다음 메시지를 받는다(ack 로 돌려줌) */
  @SubscribeMessage('chat-sync')
  onChatSync(
    @MessageBody() payload: { afterSeq?: number } | undefined,
    @WsRoom() roomId: string,
  ) {
    return this.chat.handleChatSync(roomId, afterSeqOf(payload));
  }

  // 만날 장소
  @SubscribeMessage('add-location-candidate')
  onAddLocationCandidate(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: AddLocationCandidateDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (this.rejectIfInvalid(client, roomId, validPlaceRef(payload) === null))
      return;
    if (
      this.room.rejectIfLocked(
        client,
        roomId,
        'add-location-candidate',
        seqOf(payload),
      )
    )
      return;
    return this.location.handleAddLocationCandidate(
      client,
      payload,
      roomId,
      userInfo,
    );
  }
  @SubscribeMessage('remove-location')
  onRemoveLocation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CandidateIdDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        validId(payload, 'candidateId') === null,
      )
    )
      return;
    if (
      this.room.rejectIfLocked(
        client,
        roomId,
        'remove-location',
        seqOf(payload),
      )
    )
      return;
    return this.location.handleRemoveLocationCandidate(
      client,
      payload,
      roomId,
      userInfo,
    );
  }

  // todo:edit-location-candidate-name

  @SubscribeMessage('vote-location')
  onVoteLocation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CandidateIdDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        validId(payload, 'candidateId') === null,
      )
    )
      return;
    if (
      this.room.rejectIfLocked(client, roomId, 'vote-location', seqOf(payload))
    )
      return;
    return this.location.handleVoteLocation(client, payload, roomId, userInfo);
  }

  // 메뉴 제외
  @SubscribeMessage('exclude-menu')
  onExcludeMenu(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: ExcludeMenuDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (this.rejectIfInvalid(client, roomId, validMenuItem(payload) === null))
      return;
    if (
      this.room.rejectIfLocked(client, roomId, 'exclude-menu', seqOf(payload))
    )
      return;
    return this.excludeMenu.handleExcludeMenu(
      client,
      payload,
      roomId,
      userInfo,
    );
  }

  // 메뉴 선택
  @SubscribeMessage('pick-menu')
  onPickMenu(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: MenuActionDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(client, roomId, validId(payload, 'menuId') === null)
    )
      return;
    if (this.room.rejectIfLocked(client, roomId, 'pick-menu', seqOf(payload)))
      return;
    return this.menu.handlePickMenu(client, payload, roomId, userInfo);
  }

  // 음식점 선택
  @SubscribeMessage('pick-restaurant')
  onPickRestaurant(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: RestaurantActionDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        validId(payload, 'restaurantId') === null,
      )
    )
      return;
    if (
      this.room.rejectIfLocked(
        client,
        roomId,
        'pick-restaurant',
        seqOf(payload),
      )
    )
      return;
    return this.restaurant.handlePickRestaurant(
      client,
      payload,
      roomId,
      userInfo,
    );
  }

  // 친구들에게 보일 식당 이름(#176)
  @SubscribeMessage('name-restaurant')
  onNameRestaurant(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: NameRestaurantDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectIfInvalid(
        client,
        roomId,
        validId(payload, 'restaurantId') === null ||
          typeof (payload as { name?: unknown })?.name !== 'string',
      )
    )
      return;
    if (
      this.room.rejectIfLocked(
        client,
        roomId,
        'name-restaurant',
        seqOf(payload),
      )
    )
      return;
    return this.restaurant.handleNameRestaurant(
      client,
      payload,
      roomId,
      userInfo,
    );
  }

  /** 모양이 틀린 입력은 처리하지 않고 보낸 사람에게만 거부를 알린다(보안 검토 소켓 입력 검사) */
  private rejectIfInvalid(
    client: Socket,
    roomId: string,
    invalid: boolean,
  ): boolean {
    if (!invalid) return false;
    rejectInvalid(client, this.roomService.getStage(roomId));
    return true;
  }
}
