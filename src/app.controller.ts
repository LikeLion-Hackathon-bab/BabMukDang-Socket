import {
  Body,
  Controller,
  UseGuards,
  Inject,
  Param,
  Post,
  Query,
  HttpCode,
} from '@nestjs/common';
import { RoomKeyGuard } from './room-key.guard';
import { RoomStoreService } from './domain/room/services/room.service';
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

  @Post('api/announcement/:announcementId')
  async setUpAnnouncement(
    @Param('announcementId') announcementId: string,
    @Body() body: AnnouncementRequestDto,
    @Query('authoritative') authoritative?: string,
  ) {
    const roomId = `announcement:${announcementId}`;
    // 기동 복원이 실패한 동안에는 이 방의 스냅샷을 먼저 읽는다(리뷰 S3-(4)). 아니면 바로 끝난다
    await this.announcementStore.ensureRestored(roomId);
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
  ) {
    // 복원 대기 중에 온 나가기가 noop 이 되어 나간 사람이 나중에 되살아나지 않게 한다(리뷰 S3-(4))
    await this.announcementStore.ensureRestored(
      `announcement:${announcementId}`,
    );
    return {
      result: this.announcementStore.leaveRoom(
        `announcement:${announcementId}`,
        body.userId,
        body.dissolve === true,
      ),
    };
  }
  @Post('api/invitation/:invitationId/leave')
  @HttpCode(200)
  async leaveInvitation(
    @Param('invitationId') invitationId: string,
    @Body() body: LeaveRoomDto,
  ) {
    // 복원 대기 중에 온 나가기가 noop 이 되어 나간 사람이 나중에 되살아나지 않게 한다(리뷰 S3-(4))
    await this.invitationStore.ensureRestored(`invitation:${invitationId}`);
    return {
      result: this.invitationStore.leaveRoom(
        `invitation:${invitationId}`,
        body.userId,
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
    await this.invitationStore.ensureRestored(roomId);
    return this.invitationStore.seedFromInvitation(
      roomId,
      body,
      authoritative === 'true',
    );
  }
}
