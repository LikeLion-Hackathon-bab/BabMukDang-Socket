import type { Server } from 'socket.io';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { toKstOffsetDateTime } from './meeting-time';
import {
  adoptLocation,
  adoptMeetingAt,
  adoptRestaurant,
  pinSent,
  snapshotSent,
} from './meeting-result';
import { RoomStoreService } from './room.service';
import {
  INVITATION_ROOM_ID,
  MeetingSaveError,
  RoomClosedError,
  ServerService,
} from './server.service';

/** Spring 결과 저장이 받는 이름(앞뒤 공백 제외 1–255자). 아니면 undefined */
export function validName(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length >= 1 && t.length <= 255 ? t : undefined;
}

/**
 * 약속 결과를 Spring 에 저장한다(식당 단계가 끝나 finish 로 넘어가기 전).
 * 저장에 필요한 값이 없으면 MeetingSaveError('incomplete'), 방을 닫아야 하면 RoomClosedError 를 던진다.
 * Spring 이 이미 다른 값으로 확정했다고 하면(409 data) 방 확정값을 그 값으로 맞추고(meeting-result.ts) 방에 다시 알린다.
 */
export class MeetingResultSaver {
  constructor(
    private readonly roomService: RoomStoreService,
    private readonly serverService: ServerService,
    private readonly logger: WsLogger,
  ) {}

  async saveAnnouncement(server: Server, roomId: string) {
    const final = this.roomService.getFinalState(roomId);
    const restaurant = validName(final?.restaurant?.label);
    if (!final || !restaurant)
      throw new MeetingSaveError(
        'incomplete',
        'A confirmed restaurant is required',
      );
    const room = this.roomService.getRoom(roomId);
    const sent = snapshotSent(final, ['restaurant']);
    const stored = await this.serverService.saveConfirmedRestaurant(
      roomId.slice('announcement:'.length),
      restaurant,
      final.restaurant?.ref,
    );
    // 기다리는 동안 해산·재시드됐으면 옛 값(409 채택값 포함)을 새 방에 방송하지 않는다(재리뷰 R2-1)
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다. 기다리는 동안 바뀌었으면 Spring 에 저장된 값으로 되돌려 알린다(S1)
    const drifted = pinSent(final, sent);
    if (
      stored?.restaurant &&
      adoptRestaurant(final, stored.restaurant, stored.restaurantRef)
    ) {
      this.logger.log(
        `Room ${roomId} adopted stored restaurant from Spring (409)`,
      );
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    } else if (drifted) {
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    }
  }

  async saveInvitation(server: Server, roomId: string) {
    const id = roomId.slice('invitation:'.length);
    // 숫자(1:1)나 g+숫자(그룹)가 아닌 초대 id 는 Spring 에 보내도 404/400 이다. 방을 닫는다
    if (!INVITATION_ROOM_ID.test(id))
      throw new RoomClosedError(`Invalid invitation id ${id}`, 400);
    const final = this.roomService.getFinalState(roomId);
    const meetingAt = toKstOffsetDateTime(final?.date, final?.time);
    // Spring 은 1–255자만 받는다(400 → 방 닫힘). 보내기 전에 걸러 incomplete 로 다시 고르게 한다(FU-8)
    const location = validName(final?.location?.label);
    const restaurant = validName(final?.restaurant?.label);
    if (!final || !meetingAt || !location || !restaurant)
      throw new MeetingSaveError(
        'incomplete',
        `Invitation result is incomplete (meetingAt=${meetingAt}, location=${location}, restaurant=${restaurant})`,
      );
    const room = this.roomService.getRoom(roomId);
    const sent = snapshotSent(final, [
      'date',
      'time',
      'location',
      'restaurant',
    ]);
    const stored = await this.serverService.saveInvitationResult(id, {
      meetingAt,
      location,
      restaurant,
      ...(final.location?.ref && { locationRef: final.location.ref }),
      ...(final.restaurant?.ref && { restaurantRef: final.restaurant.ref }),
    });
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다(S1)
    let changed = pinSent(final, sent);
    if (!stored) {
      if (changed)
        server
          .to(roomId)
          .emit('final-state-response', { roomId, finalState: final });
      return;
    }
    if (stored.restaurant)
      changed =
        adoptRestaurant(final, stored.restaurant, stored.restaurantRef) ||
        changed;
    if (stored.location)
      changed =
        adoptLocation(
          final,
          stored.location,
          stored.locationRef,
          room?.location?.candidates.values(),
        ) || changed;
    if (
      stored.meetingAt &&
      Date.parse(stored.meetingAt) !== Date.parse(meetingAt)
    )
      changed =
        adoptMeetingAt(
          final,
          stored.meetingAt,
          Array.from(room?.time?.pickedByUser.values() ?? []).flat(),
        ) || changed;
    if (changed) {
      this.logger.log(`Room ${roomId} adopted stored result from Spring (409)`);
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    }
  }
}
