import {
  Body,
  Controller,
  UseGuards,
  Inject,
  Param,
  Post,
  Query,
  HttpCode,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RoomKeyGuard } from './room-key.guard';
import {
  RoomStoreService,
  toDissolveReason,
} from './domain/room/services/room.service';
import {
  AnnouncementRequestDto,
  InvitationRequestDto,
  LeaveRoomDto,
} from './domain/room/dto/server';
import { ANNOUNCEMENT_ROOM_STORE } from './namespace/announcement.handlers';
import { INVITATION_ROOM_STORE } from './namespace/invitation.handlers';

/**
 * Spring 전용 서버 간 엔드포인트. 모두 X-Room-Key 가 필요하다.
 * 개발용 GET /(임의 사용자 JWT 발급)와 GET test/* 는 쓰는 곳이 없어 지웠다(보안 리뷰 M1).
 */
@Controller()
@UseGuards(RoomKeyGuard)
export class AppController {
  constructor(
    @Inject(ANNOUNCEMENT_ROOM_STORE)
    private readonly announcementStore: RoomStoreService,
    @Inject(INVITATION_ROOM_STORE)
    private readonly invitationStore: RoomStoreService,
  ) {}

  /**
   * 기동 복원이 실패한 동안 그 방의 스냅샷도 읽지 못하면 새 방을 만들지 않고 503 을 준다.
   * 새 waiting 방이 Redis 의 진행 상태를 덮어쓰기 때문이다(후속 리뷰 FU-4).
   * Spring RoomEntryService 는 실패를 "잠시 후 다시 시도"로 처리한다.
   */
  private async ensureAvailable(store: RoomStoreService, roomId: string) {
    if ((await store.ensureRestored(roomId)) === 'unavailable')
      throw new ServiceUnavailableException(
        'Room state is being restored. Retry shortly.',
      );
  }

  @Post('api/announcement/:announcementId')
  async setUpAnnouncement(
    @Param('announcementId') announcementId: string,
    @Body() body: AnnouncementRequestDto,
    @Query('authoritative') authoritative?: string,
  ) {
    const roomId = `announcement:${announcementId}`;
    // 기동 복원이 실패한 동안에는 이 방의 스냅샷을 먼저 읽는다(리뷰 S3-(4)). 아니면 바로 끝난다
    await this.ensureAvailable(this.announcementStore, roomId);
    return this.announcementStore.seedFromAnnouncement(
      roomId,
      body,
      authoritative === 'true',
    );
  }
  @Post('api/announcement/:announcementId/leave')
  @HttpCode(200)
  async leaveAnnouncement(
    @Param('announcementId') announcementId: string,
    @Body() body: LeaveRoomDto,
    // 작성자가 공고를 취소하면 Spring 이 ?reason=announcement-canceled 를 붙인다.
    // 본문이 아니라 쿼리로 받는다: 본문의 모르는 칸은 옛 서버가 400으로 막는다(forbidNonWhitelisted)
    @Query('reason') reason?: string,
  ) {
    // 복원 대기 중이면 그 방을 먼저 되살리고, 못 읽으면 미뤄 둔다(리뷰 S3-(4), FU-6)
    return {
      result: await this.announcementStore.leaveRoomRestoring(
        `announcement:${announcementId}`,
        String(body.userId),
        body.dissolve === true,
        toDissolveReason(reason),
      ),
    };
  }
  @Post('api/invitation/:invitationId/leave')
  @HttpCode(200)
  async leaveInvitation(
    @Param('invitationId') invitationId: string,
    @Body() body: LeaveRoomDto,
  ) {
    // 복원 대기 중이면 그 방을 먼저 되살리고, 못 읽으면 미뤄 둔다(리뷰 S3-(4), FU-6)
    return {
      result: await this.invitationStore.leaveRoomRestoring(
        `invitation:${invitationId}`,
        String(body.userId),
        body.dissolve === true,
      ),
    };
  }
  @Post('api/invitation/:invitationId')
  async setUpInvitation(
    @Param('invitationId') invitationId: string,
    @Body() body: InvitationRequestDto,
    @Query('authoritative') authoritative?: string,
  ) {
    const roomId = `invitation:${invitationId}`;
    await this.ensureAvailable(this.invitationStore, roomId);
    return this.invitationStore.seedFromInvitation(
      roomId,
      body,
      authoritative === 'true',
    );
  }
}
