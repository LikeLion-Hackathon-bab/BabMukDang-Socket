import type { PlaceRef } from 'src/domain/common/place-ref';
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

/** 응답 없이 연결 단계에서 실패했는지(다시 보내도 안전한 경우) */
export function isConnectError(e: unknown): boolean {
  const err = e as AxiosError | undefined;
  if (!err || err.response) return false;
  return [
    'ECONNREFUSED',
    'ECONNRESET',
    'EAI_AGAIN',
    'ENOTFOUND',
    'EHOSTUNREACH',
  ].includes(err.code ?? '');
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
 * 초대 방 결과(contracts/invitation-result.md). location·restaurant 는 대체 글자(사용자 검색어, '{메뉴} 식당')다.
 * 카카오 이름·좌표는 보내지 않고 장소 참조만 보낸다(#176). 참조는 선택 값이라 옛 Spring 은 무시한다.
 */
export interface InvitationMeetingResult {
  meetingAt: string; // 오프셋 포함 ISO 8601 (예: 2026-12-01T13:00:00+09:00)
  location: string;
  restaurant: string;
  locationRef?: PlaceRef;
  restaurantRef?: PlaceRef;
}

/** Spring 이 409 로 돌려주는 이미 저장된 결과. 참조는 검사 전 값이라 parsePlaceRef 로 고쳐 쓴다 */
export interface StoredInvitationResult {
  meetingAt?: string;
  location?: string;
  restaurant?: string;
  locationRef?: unknown;
  restaurantRef?: unknown;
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
      await this.postWithConnectRetry(base + path, body, key);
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

  /** 결과 저장을 다시 보내는 간격. Spring 을 바꿔 띄우는 몇 초 동안 연결이 거부될 수 있다 */
  resultConnectRetryDelaysMs: readonly number[] = [500, 1500];

  /**
   * 연결 자체가 안 된 경우(거부·끊김·이름 못 찾음)만 다시 보낸다. Spring 이 요청을 받지 못했으니 겹쳐 저장될 일이 없고,
   * 받았더라도 같은 값이면 Spring 이 409 + 저장값으로 답한다. 응답이 온 실패와 시간 초과는 바로 넘긴다.
   */
  private async postWithConnectRetry(url: string, body: unknown, key: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await lastValueFrom(
          this.http.post(url, body, {
            headers: { 'X-Room-Key': key },
            timeout: 5000,
          }),
        );
      } catch (e) {
        const delay = this.resultConnectRetryDelaysMs[attempt];
        if (delay === undefined || !isConnectError(e)) throw e;
        this.logger.warn(
          `POST ${url} connect failed (${(e as AxiosError).code}), retry ${attempt + 1}`,
        );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  /** contracts/meeting-result.md */
  async saveConfirmedRestaurant(
    postId: string,
    restaurant: string,
    restaurantRef?: PlaceRef,
  ): Promise<{ restaurant: string; restaurantRef?: unknown } | undefined> {
    return this.postRoomResult<{ restaurant: string; restaurantRef?: unknown }>(
      '/api/v1/meetings/' + encodeURIComponent(postId) + '/result',
      restaurantRef ? { restaurant, restaurantRef } : { restaurant },
    );
  }

  /**
   * contracts/invitation-result.md
   * 1:1 초대 방(invitation:12)은 초대 id, 그룹 초대 방(invitation:g3)은 그룹 id 로 저장한다(TimeToEat#399).
   */
  async saveInvitationResult(
    invitationId: string,
    result: InvitationMeetingResult,
  ): Promise<StoredInvitationResult | undefined> {
    const group = GROUP_ROOM_ID.exec(invitationId);
    if (group)
      return this.postRoomResult<StoredInvitationResult>(
        '/api/v1/meetings/invitation-groups/' + group[1] + '/result',
        { groupId: Number(group[1]), ...result },
      );
    return this.postRoomResult<StoredInvitationResult>(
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
