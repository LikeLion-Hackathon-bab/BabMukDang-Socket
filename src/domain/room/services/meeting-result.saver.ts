import type { Server } from 'socket.io';
import { WsLogger } from 'src/domain/common/logger/ws-logger.service';
import { isSamePlaceRef, parsePlaceRef } from 'src/domain/common/place-ref';
import { FinalState } from '../types/room.type';
import { fromOffsetDateTime, toKstOffsetDateTime } from './meeting-time';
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
 * Spring 이 이미 다른 값으로 확정했다고 하면(409 data) 방 확정값을 그 값으로 맞추고 방에 다시 알린다.
 */
export class MeetingResultSaver {
  constructor(
    private readonly roomService: RoomStoreService,
    private readonly serverService: ServerService,
    private readonly logger: WsLogger,
  ) {}

  /**
   * Spring 이 이미 다른 값으로 확정했다고 하면(409 data) 그 값을 방 확정값으로 맞춘다.
   * 저장된 장소 참조가 있으면 그 참조를 쓰고, 옛 값이라 글자만 있으면 글자만 둔다(#176).
   * 같은 카카오 id 면 바꾸지 않는다.
   */
  private adoptRestaurant(
    final: FinalState,
    label: string,
    rawRef: unknown,
  ): boolean {
    const ref = parsePlaceRef(rawRef);
    const current = final.restaurant;
    if (current?.label === label && current.ref?.placeId === ref?.placeId)
      return false;
    final.restaurant = { id: ref?.placeId ?? '', label, ...(ref && { ref }) };
    return true;
  }

  /** 초대 409: 저장된 장소. 같은 카카오 id 의 후보가 있으면 그 후보를 통째로 쓴다(리뷰 S6) */
  private adoptLocation(
    roomId: string,
    final: FinalState,
    label: string,
    rawRef: unknown,
  ): boolean {
    const ref = parsePlaceRef(rawRef);
    const current = final.location;
    if (current?.label === label && current.ref.placeId === ref?.placeId)
      return false;
    const store = this.roomService.getRoom(roomId)?.location;
    const known = ref
      ? Array.from(store?.candidates.values() ?? []).find((c) =>
          isSamePlaceRef(c.ref, ref),
        )
      : undefined;
    // 참조가 없는 옛 값은 글자만 둔다. 화면은 글자를 보이고 지도는 그리지 않는다
    final.location = known ?? { id: '', label, ref: ref ?? { query: label } };
    return true;
  }

  /**
   * 초대 409: 저장된 시각을 방의 날짜·시간 형식에 맞춘다(재리뷰 R2-13).
   * 날짜는 방이 쓰던 형식('YYYY-MM-DD' 또는 'YY. MM. DD')을 따르고, 시간은 그 시각으로
   * 시작하는 선택지('HH:mm–HH:mm')가 있으면 그 범위를 쓴다.
   */
  private adoptMeetingAt(
    roomId: string,
    final: FinalState,
    storedAt: string,
  ): boolean {
    const when = fromOffsetDateTime(storedAt);
    if (!when) return false;
    const [yy, mm, dd] = when.date.split('. ');
    const date = /^\d{4}-\d{2}-\d{2}/.test(final.date ?? '')
      ? `20${yy}-${mm}-${dd}`
      : when.date;
    const picked = Array.from(
      this.roomService.getRoom(roomId)?.time?.pickedByUser.values() ?? [],
    ).flat();
    const range = picked.find((t) =>
      new RegExp(`^${when.time}\\s*[–-]`).test(t),
    );
    final.date = date;
    // 보낸 시간 범위가 같은 시각으로 시작하면(날짜만 달랐음) 합의된 범위를 그대로 둔다(후속 리뷰 FU-9)
    if (!new RegExp(`^${when.time}(\\s*[–-]|$)`).test(final.time ?? ''))
      final.time = range ?? when.time;
    return true;
  }

  async saveAnnouncement(server: Server, roomId: string) {
    const final = this.roomService.getFinalState(roomId);
    const restaurant = validName(final?.restaurant?.label);
    if (!final || !restaurant)
      throw new MeetingSaveError(
        'incomplete',
        'A confirmed restaurant is required',
      );
    const room = this.roomService.getRoom(roomId);
    const sent = structuredClone(final.restaurant);
    const stored = await this.serverService.saveConfirmedRestaurant(
      roomId.slice('announcement:'.length),
      restaurant,
      final.restaurant?.ref,
    );
    // 기다리는 동안 해산·재시드됐으면 옛 값(409 채택값 포함)을 새 방에 방송하지 않는다(재리뷰 R2-1)
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다. 기다리는 동안 바뀌었으면 Spring 에 저장된 값으로 되돌려 알린다(S1)
    const drifted = JSON.stringify(final.restaurant) !== JSON.stringify(sent);
    final.restaurant = sent;
    if (
      stored?.restaurant &&
      this.adoptRestaurant(final, stored.restaurant, stored.restaurantRef)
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
    const sent = structuredClone({
      date: final.date,
      time: final.time,
      location: final.location,
      restaurant: final.restaurant,
    });
    const stored = await this.serverService.saveInvitationResult(id, {
      meetingAt,
      location,
      restaurant,
      ...(final.location?.ref && { locationRef: final.location.ref }),
      ...(final.restaurant?.ref && { restaurantRef: final.restaurant.ref }),
    });
    if (this.roomService.getRoom(roomId) !== room) return;
    // 보낸 값으로 고정한다(S1)
    let changed =
      JSON.stringify({
        date: final.date,
        time: final.time,
        location: final.location,
        restaurant: final.restaurant,
      }) !== JSON.stringify(sent);
    Object.assign(final, sent);
    if (!stored) {
      if (changed)
        server
          .to(roomId)
          .emit('final-state-response', { roomId, finalState: final });
      return;
    }
    if (stored.restaurant)
      changed =
        this.adoptRestaurant(final, stored.restaurant, stored.restaurantRef) ||
        changed;
    if (stored.location)
      changed =
        this.adoptLocation(
          roomId,
          final,
          stored.location,
          stored.locationRef,
        ) || changed;
    if (
      stored.meetingAt &&
      Date.parse(stored.meetingAt) !== Date.parse(meetingAt)
    )
      changed = this.adoptMeetingAt(roomId, final, stored.meetingAt) || changed;
    if (changed) {
      this.logger.log(`Room ${roomId} adopted stored result from Spring (409)`);
      server
        .to(roomId)
        .emit('final-state-response', { roomId, finalState: final });
    }
  }
}
