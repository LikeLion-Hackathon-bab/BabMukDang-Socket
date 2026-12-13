import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketServer,
} from '@nestjs/websockets';
import { UnauthorizedException, UseInterceptors } from '@nestjs/common';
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
import { SampledWarn } from 'src/domain/common/logger/sampled-warn';
import { WsErrorInterceptor } from 'src/domain/common/ws-error.interceptor';
import { RoomStoreService } from 'src/domain/room';
import { ChatHandlers } from 'src/domain/chat';
import { LocationHandlers } from 'src/domain/location';
import { MenuHandlers } from 'src/domain/menu';
import { RestaurantHandlers } from 'src/domain/restaurant';
import { ExcludeMenuHandlers } from 'src/domain/exclude-menu';
import { RoomHandlers } from 'src/domain/room';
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
import {
  rejectInvalid,
  validBoolean,
  validChatText,
  validId,
  validPlaceRef,
  validMenuItem,
  seqOf,
  validClientMessageId,
  afterSeqOf,
} from 'src/domain/common/ws-payload';
import {
  TOO_MANY_CONNECTIONS_MESSAGE,
  WsRateLimiter,
} from 'src/domain/common/ws-rate-limit';
import type { RoomKind } from './room-namespace.providers';

/**
 * 공고·초대 게이트웨이의 공통 부분: 연결 검사, 연결 직후 보내는 상태, 두 방 모두 받는 이벤트.
 * 하위 클래스는 @WebSocketGateway(네임스페이스)와 방 종류마다 다른 점만 둔다.
 * 이벤트 핸들러를 하위 클래스에서 같은 이름으로 다시 선언하지 않는다(부모 것과 둘 다 등록된다).
 */
// 전역 APP_INTERCEPTOR 는 게이트웨이에 걸리지 않는다. 처리 중 오류를 action-rejected(server-error)로 보낸다
@UseInterceptors(WsErrorInterceptor)
export abstract class RoomNamespaceGateway
  implements
    OnGatewayInit,
    OnGatewayConnection<Socket>,
    OnGatewayDisconnect<Socket>
{
  protected abstract readonly kind: RoomKind;
  /** 재조율(recoordinate)이 단계 앞뒤를 가리는 순서표 */
  protected abstract readonly stageMap: Record<string, number>;

  @WebSocketServer()
  server!: Server;

  /** 토큰이 틀린 연결은 10초에 한 줄만 WARN 으로 남긴다 */
  private readonly authFailLog = new SampledWarn(
    (n) => `Rejected ${n} connection(s): invalid token`,
  );

  constructor(
    protected readonly roomService: RoomStoreService,
    private readonly jwtService: JwtService,
    protected readonly logger: WsLogger,
    protected readonly chat: ChatHandlers,
    protected readonly location: LocationHandlers,
    protected readonly menu: MenuHandlers,
    protected readonly restaurant: RestaurantHandlers,
    protected readonly excludeMenu: ExcludeMenuHandlers,
    protected readonly room: RoomHandlers,
    private readonly rateLimiter: WsRateLimiter,
    private readonly memberStatus: MemberStatusChecker,
  ) {}

  /** 모두 준비하면 다음 단계로 넘기는 처리를 건다(방 종류마다 단계가 다르다) */
  protected abstract startAutoProgress(server: Server): void;

  /** 도메인 핸들러가 이 네임스페이스로만 방송하게 서버를 넘긴다 */
  protected bindDomainServers(server: Server): void {
    this.location.server = server;
    this.menu.server = server;
    this.restaurant.server = server;
    this.excludeMenu.server = server;
  }

  /** initial-state-response 에 방 종류마다 더 담는 값 */
  protected initialStateExtras(roomId: string): Record<string, unknown> {
    void roomId;
    return {};
  }

  // ===== 미들웨어 =====
  afterInit(server: Server) {
    this.server = server;
    this.startAutoProgress(this.server);
    this.room.handleRoomLifecycle(this.server);
    this.room.handleInitialStateResponse(this.server);
    this.room.handleFinalStateResponse(this.server);
    this.bindDomainServers(this.server);

    server.use((socket: Socket, next) => {
      try {
        // 1) 토큰 검증 (handshake.auth.token)
        const auth = socket.handshake.auth as Record<string, unknown>;
        const token = typeof auth?.token === 'string' ? auth.token : undefined;

        if (!token) return next(new Error('Unauthorized: token missing'));

        const userInfo = verifyToken(token, this.jwtService);
        // 붙었다 끊기를 반복하면 방 전체에 입장·퇴장 방송과 채팅 기록 전송이 생긴다
        const wait = this.rateLimiter.admitConnect(userInfo.sub, this.logger);
        if (wait > 0) {
          const err = new Error(TOO_MANY_CONNECTIONS_MESSAGE) as Error & {
            data?: unknown;
          };
          err.data = { reason: 'too-many-connections', retryAfterMs: wait };
          return next(err);
        }
        closeWhenTokenExpires(socket, userInfo.exp);

        // 2) socket.data에 저장
        const data = socket.data as {
          userId?: string;
          username?: string;
          roomId?: string;
        };
        data.userId = userInfo.sub;
        data.username = userInfo.username;

        // 3) roomId 확보. 비어 있으면 이 사람이 참여자로 있는 이 네임스페이스의 방을 찾는다
        const rawRoomId =
          (socket.handshake.query.roomId as string | undefined) ||
          this.findJoinableRoom(data.userId);
        if (!rawRoomId) return next(new Error('No room found for this user'));
        // 네임스페이스마다 방 id 를 나눠 공고·초대 저장소가 섞이지 않게 한다
        const roomId = `${this.kind}:${rawRoomId}`;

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
        if (error instanceof UnauthorizedException) {
          // 틀린 토큰은 인증 없이도 마음대로 보낼 수 있다. ERROR 를 한 줄씩 남기면 진짜 오류가 묻힌다
          this.authFailLog.hit(this.logger);
        } else {
          const errorMessage =
            error instanceof Error ? error.message : 'Unknown error';
          this.logger.error(`Connection middleware failed: ${errorMessage}`);
        }
        next(new Error('Unauthorized: invalid token'));
      }
    });
  }

  /** 이 사람이 참여자인 이 네임스페이스 방의 접두어 없는 id */
  private findJoinableRoom(userId: string): string | undefined {
    const prefix = `${this.kind}:`;
    for (const rid of this.roomService.getAllRooms().keys())
      if (rid.startsWith(prefix) && this.roomService.canJoin(rid, userId))
        return rid.slice(prefix.length);
    return undefined;
  }

  // ===== 연결 핸들러 =====
  handleConnection(client: Socket) {
    try {
      const { userInfo, roomId } = getWsCtx(client);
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
        // 한 사용자가 너무 많이 붙어 있으면 가장 오래된 연결을 끊는다
        this.rateLimiter.trackConnection(client, userInfo.userId, this.logger);
        // 붙어 있는 동안 정지·로그아웃되면 끊는다
        watchMemberStatus(client, this.memberStatus);
        client.emit('chat-messages', this.roomService.getChatMessages(roomId));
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
          ...this.initialStateExtras(roomId),
        });
        // 방 정보 알림 (접두어 없는 roomId)
        client.emit('room-assigned', { roomId: roomId.split(':')[1] });
        // 다른 경로와 같은 모양 {roomId, finalState} 로 보낸다. 재접속 때 지금까지의 확정값을 받는다(재리뷰 q3 §4)
        client.emit('final-state-response', {
          roomId,
          finalState: this.roomService.getFinalState(roomId),
        });
        // 재연결한 화면은 준비를 해제한다. 서버도 맞추고 남은 사람에게 준비 수를 알린다(S4·S5)
        this.room.syncReadyOnReconnect(
          this.server,
          client,
          roomId,
          userInfo.userId,
        );
        // 현재 단계 상태는 들어온 사람에게만 보낸다(남은 사람 화면은 이미 최신이다)
        this.roomService.getStageState(roomId, client.id);

        // 이미 있던 사람에게 새 명단을 알린다. 들어온 사람은 위 initial-state-response 의 명단을 쓴다
        client
          .to(roomId)
          .emit(
            'join-room',
            Array.from(this.roomService.getParticipants(roomId).values()),
          );
        this.logger
          .bind({
            ns: client.nsp?.name,
            event: 'connection',
            sid: client.id,
            roomId,
            userId: userInfo.userId,
            gateway: this.constructor.name,
            handler: 'handleConnection',
          })
          .log(`User ${userInfo.userId} joined room ${roomId}`);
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
    this.logger
      .bind({
        ns: client.nsp?.name,
        event: 'disconnect',
        sid: client.id,
        roomId,
        userId: userInfo?.userId,
        gateway: this.constructor.name,
        handler: 'handleDisconnect',
      })
      .log(`Client disconnected: ${client.id}`);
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
      this.stageMap,
    );
  }

  /** 화면이 단계 번호가 건너뛴 것을 보면 지금 방 상태를 다시 받는다 */
  @SubscribeMessage('sync-room')
  onSyncRoom(@ConnectedSocket() client: Socket, @WsRoom() roomId: string) {
    this.room.sendRoomSnapshot(client, roomId);
  }

  /**
   * 누가 준비했는지(ack 로 돌려줌). 대기실 재촉 알림이 아직 안 온 친구를 고를 때만 부른다.
   * ready-state-changed 는 수만 보내므로 따로 묻는다(그 payload 는 그대로 둔다).
   */
  @SubscribeMessage('ready-users')
  onReadyUsers(@WsRoom() roomId: string) {
    const readyUserIds = Array.from(
      this.roomService.getParticipants(roomId).values(),
    )
      .filter((p) => p.ready === true)
      .map((p) => String(p.userId));
    return { readyUserIds };
  }

  // ===== Event routing to domain handlers =====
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
    if (
      this.rejectUnlessAllowed(
        client,
        roomId,
        'add-location-candidate',
        payload,
        validPlaceRef(payload) === null,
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
      this.rejectUnlessAllowed(
        client,
        roomId,
        'remove-location',
        payload,
        validId(payload, 'candidateId') === null,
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

  @SubscribeMessage('vote-location')
  onVoteLocation(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: CandidateIdDto,
    @WsRoom() roomId: string,
    @WsUser() userInfo: UserInfo,
  ) {
    if (
      this.rejectUnlessAllowed(
        client,
        roomId,
        'vote-location',
        payload,
        validId(payload, 'candidateId') === null,
      )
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
    if (
      this.rejectUnlessAllowed(
        client,
        roomId,
        'exclude-menu',
        payload,
        validMenuItem(payload) === null,
      )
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
      this.rejectUnlessAllowed(
        client,
        roomId,
        'pick-menu',
        payload,
        validId(payload, 'menuId') === null,
      )
    )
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
      this.rejectUnlessAllowed(
        client,
        roomId,
        'pick-restaurant',
        payload,
        validId(payload, 'restaurantId') === null,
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
      this.rejectUnlessAllowed(
        client,
        roomId,
        'name-restaurant',
        payload,
        validId(payload, 'restaurantId') === null ||
          typeof (payload as { name?: unknown })?.name !== 'string',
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
  protected rejectIfInvalid(
    client: Socket,
    roomId: string,
    invalid: boolean,
  ): boolean {
    if (!invalid) return false;
    rejectInvalid(client, this.roomService.getStage(roomId));
    return true;
  }

  /**
   * 고르기 이벤트 앞의 두 검사. 모양이 틀렸거나, 다음 단계로 넘어가는 중(잠금)이거나
   * 지난 단계 번호(stageSeq)로 온 것이면 처리하지 않는다. 거부했으면 true.
   */
  protected rejectUnlessAllowed(
    client: Socket,
    roomId: string,
    event: string,
    payload: unknown,
    invalid: boolean,
  ): boolean {
    return (
      this.rejectIfInvalid(client, roomId, invalid) ||
      this.room.rejectIfLocked(client, roomId, event, seqOf(payload))
    );
  }
}
