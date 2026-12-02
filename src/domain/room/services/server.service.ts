import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { AxiosError } from 'axios';
import { lastValueFrom, retry, timeout } from 'rxjs';
import {
  AnnouncementResultRequestDto,
  InvitationResultRequestDto,
} from '../dto/server';

/**
 * 방이 더 이상 유효하지 않아 닫아야 하는 저장 실패.
 * 409 인데 data(저장값)가 없음(다시 모집 중인 공고, 수락되지 않은 초대),
 * 404(공고·초대 없음), 400(보낸 값을 Spring 이 받지 않음: 같은 값으로는 다시 해도 실패).
 */
export class RoomClosedError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RoomClosedError';
  }
}

/**
 * meeting-save-failed 의 reason (contracts/socket-followups.md §1).
 * - timeout: Spring 응답이 5초 안에 오지 않음. 다시 하면 될 수 있다
 * - server: 5xx·연결 실패. 다시 하면 될 수 있다
 * - incomplete: 확정값(식당·장소·날짜·시간)이 비어 보낼 수 없음. 고르고 다시 준비하면 된다
 * - rejected: 키가 틀리거나(401/403) 저장 주소·키가 설정되지 않음. 운영 설정 문제라 다시 해도 안 된다
 */
export type MeetingSaveFailReason =
  'timeout' | 'server' | 'incomplete' | 'rejected';

export class MeetingSaveError extends Error {
  constructor(
    readonly reason: MeetingSaveFailReason,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MeetingSaveError';
  }

  get retryable(): boolean {
    return this.reason !== 'rejected';
  }
}

/** Spring 전역 처리기가 "경로 없음"에 쓰는 문구. 업무 404 와 구분한다 */
export const SPRING_PATH_NOT_FOUND = '요청한 경로를 찾을 수 없습니다.';

/**
 * Spring ApiResponse 본문({code:"HTTP_4xx", message})을 가진 업무 거절인지.
 * 프록시 HTML, 빈 본문, Spring 의 "경로 없음" 404 는 아니다.
 */
export function isSpringBusinessError(err: AxiosError): boolean {
  const res = err.response;
  if (!res) return false;
  const type = String(res.headers?.['content-type'] ?? '');
  const body = res.data as { code?: unknown; message?: unknown } | undefined;
  if (!type.includes('json') || !body || typeof body !== 'object') return false;
  if (body.code !== `HTTP_${res.status}`) return false;
  if (typeof body.message !== 'string' || !body.message.trim()) return false;
  return body.message.trim() !== SPRING_PATH_NOT_FOUND;
}

/** 저장 실패를 Client 에 보낼 이유로 나눈다. RoomClosedError 는 호출한 쪽이 먼저 거른다 */
export function classifySaveError(e: unknown): MeetingSaveError {
  if (e instanceof MeetingSaveError) return e;
  const err = e as AxiosError & { name?: string };
  const status = err?.response?.status;
  if (status === 401 || status === 403)
    return new MeetingSaveError(
      'rejected',
      `Spring rejected room key (${status})`,
      status,
    );
  // 404·400(업무 거절이 아닌 것: 경로 오설정·프록시)·405 는 설정 문제라 다시 해도 같다(FU-2, FU-15)
  if (status === 404 || status === 400 || status === 405)
    return new MeetingSaveError(
      'rejected',
      `Spring result endpoint answered ${status} (check SPRING_API_SERVER)`,
      status,
    );
  // 키에 헤더로 보낼 수 없는 문자가 있으면 요청 전에 TypeError 가 난다(FU-15)
  if (
    (err as { code?: string })?.code === 'ERR_INVALID_CHAR' ||
    (e instanceof TypeError && /header/i.test(e.message))
  )
    return new MeetingSaveError(
      'rejected',
      'ROOM_RESULT_KEY has characters not allowed in a header',
    );
  if (
    err?.code === 'ECONNABORTED' ||
    err?.code === 'ETIMEDOUT' ||
    err?.name === 'TimeoutError'
  )
    return new MeetingSaveError('timeout', err.message ?? 'timeout', status);
  return new MeetingSaveError(
    'server',
    (e instanceof Error ? e.message : String(e)) || 'Unknown error',
    status,
  );
}

/** 그룹 초대 방 id("g" + 숫자). 1:1 초대 방 id 는 숫자만 */
export const GROUP_ROOM_ID = /^g(\d+)$/;
/** 초대 방 id 로 쓸 수 있는 값: 1:1(숫자) 또는 그룹(g + 숫자) */
export const INVITATION_ROOM_ID = /^g?\d+$/;

/**
 * 확정한 식당 위치(TimeToEat#470). 밥약 상세 지도에 쓴다. 선택 값이라 옛 Spring 은 무시한다.
 * 식당 고르기 단계의 카카오 검색 결과에서 가져온다.
 */
export interface RestaurantPlace {
  placeId?: string;
  lat: number;
  lng: number;
  address?: string;
  placeUrl?: string;
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() && value.trim().length <= max
    ? value.trim()
    : undefined;

/** 좌표가 숫자가 아니면 보내지 않는다(Spring 도 한 번 더 거른다). */
export function restaurantPlaceOf(
  restaurant: unknown,
): RestaurantPlace | undefined {
  if (!restaurant || typeof restaurant !== 'object') return undefined;
  const r = restaurant as Record<string, unknown>;
  const lat = Number(r.lat ?? r.y);
  const lng = Number(r.lng ?? r.x);
  if (
    (r.lat ?? r.y) == null ||
    (r.lng ?? r.x) == null ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng)
  )
    return undefined;
  const place: RestaurantPlace = { lat, lng };
  // 카카오 장소 id 는 숫자다. 약속 장소를 앞에 둔 식당(id 'place-…')처럼 다른 값은 보내지 않는다
  const rawId = text(typeof r.id === 'number' ? String(r.id) : r.id, 64);
  const placeId = rawId && /^\d+$/.test(rawId) ? rawId : undefined;
  const address = text(r.road_address_name, 255) ?? text(r.address_name, 255);
  const placeUrl = text(r.place_url, 512);
  if (placeId) place.placeId = placeId;
  if (address) place.address = address;
  if (placeUrl) place.placeUrl = placeUrl;
  return place;
}

export interface InvitationMeetingResult {
  meetingAt: string; // 오프셋 포함 ISO 8601 (예: 2026-12-01T13:00:00+09:00)
  location: string;
  restaurant: string;
  restaurantPlace?: RestaurantPlace;
}

type HttpResult<T> =
  | { ok: true; data: T; status: number }
  | { ok: false; status: number; message: string };

@Injectable()
export class ServerService {
  private readonly logger = new Logger(ServerService.name);
  constructor(private readonly http: HttpService) {}

  private async safeGet<T>(url: string): Promise<HttpResult<T>> {
    try {
      const { data, status } = await lastValueFrom(
        this.http.get<T>(url).pipe(
          timeout(5000), // 5초 타임아웃
          retry(2), // 일시 오류 시 2회 재시도
        ),
      );
      return { ok: true, data, status };
    } catch (e) {
      const err = e as AxiosError;
      this.logger.error(`GET ${url} failed`, err.stack);
      return {
        ok: false,
        status: err.response?.status ?? 500,
        message: err.message,
      };
    }
  }

  private async safePost<T>(url: string, body: any): Promise<HttpResult<T>> {
    try {
      const { data, status } = await lastValueFrom(
        this.http.post<T>(url, body).pipe(timeout(5000), retry(1)),
      );
      return { ok: true, data, status };
    } catch (e) {
      const err = e as AxiosError;
      this.logger.error(`POST ${url} failed`, err.stack);
      return {
        ok: false,
        status: err.response?.status ?? 500,
        message: err.message,
      };
    }
  }

  /**
   * Spring 결과 저장 공통: 2xx → undefined(보낸 값 그대로 확정),
   * 409 + data → Spring 에 이미 저장된 값(앞 요청이 시간 초과였지만 늦게 커밋된 경우),
   * 그 밖의 실패는 throw (단계를 넘기지 않는다).
   */
  private async postRoomResult<T>(
    path: string,
    body: unknown,
  ): Promise<T | undefined> {
    const key = process.env.ROOM_RESULT_KEY;
    const origin = process.env.SPRING_API_SERVER;
    if (!key || !origin)
      throw new MeetingSaveError(
        'rejected',
        'Room result destination is not configured',
      );
    const base = origin.replace(/\/+$/, '').replace(/\/api\/v1$/, '');
    try {
      await lastValueFrom(
        this.http.post(base + path, body, {
          headers: { 'X-Room-Key': key },
          timeout: 5000,
        }),
      );
      return undefined;
    } catch (e) {
      const err = e as AxiosError<{ data?: T; message?: string }>;
      if (err.response?.status === 409) {
        const stored = err.response.data?.data;
        if (stored) return stored;
        throw new RoomClosedError(
          err.response.data?.message ?? 'Room result rejected (409)',
          409,
        );
      }
      // Spring 이 업무로 거절한 404(공고·초대 없음)와 400(값 거부)만 방을 닫는다(리뷰 S7).
      // 경로 404(SPRING_API_SERVER 오설정), 프록시 HTML 404, 본문 없는 404 는 설정 문제라
      // 방을 지우지 않고 rejected 로 알린다(후속 리뷰 FU-2)
      const status = err.response?.status;
      if ((status === 404 || status === 400) && isSpringBusinessError(err))
        throw new RoomClosedError(
          err.response?.data?.message ?? `Room result rejected (${status})`,
          status,
        );
      throw classifySaveError(e);
    }
  }

  /** contracts/meeting-result.md */
  async saveConfirmedRestaurant(
    postId: string,
    restaurant: string,
    restaurantPlace?: RestaurantPlace,
  ): Promise<{ restaurant: string } | undefined> {
    return this.postRoomResult<{ restaurant: string }>(
      '/api/v1/meetings/' + encodeURIComponent(postId) + '/result',
      restaurantPlace ? { restaurant, restaurantPlace } : { restaurant },
    );
  }

  /**
   * contracts/invitation-result.md
   * 1:1 초대 방(invitation:12)은 초대 id, 그룹 초대 방(invitation:g3)은 그룹 id 로 저장한다(TimeToEat#399).
   */
  async saveInvitationResult(
    invitationId: string,
    result: InvitationMeetingResult,
  ): Promise<InvitationMeetingResult | undefined> {
    const group = GROUP_ROOM_ID.exec(invitationId);
    if (group)
      return this.postRoomResult<InvitationMeetingResult>(
        '/api/v1/meetings/invitation-groups/' + group[1] + '/result',
        { groupId: Number(group[1]), ...result },
      );
    return this.postRoomResult<InvitationMeetingResult>(
      '/api/v1/meetings/invitations/' +
        encodeURIComponent(invitationId) +
        '/result',
      { invitationId: Number(invitationId), ...result },
    );
  }

  async postAnnouncementResult(
    roomId: string,
    dto: AnnouncementResultRequestDto,
  ) {
    return this.safePost<AnnouncementResultRequestDto>(
      `${process.env.SPRING_API_SERVER}/announcement/${roomId}`,
      dto,
    );
  }

  async postInvitationResult(roomId: string, dto: InvitationResultRequestDto) {
    return this.safePost<InvitationResultRequestDto>(
      `${process.env.SPRING_API_SERVER}/invitation/${roomId}`,
      dto,
    );
  }
}
