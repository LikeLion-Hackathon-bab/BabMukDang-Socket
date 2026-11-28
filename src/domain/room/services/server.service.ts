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
  | 'timeout'
  | 'server'
  | 'incomplete'
  | 'rejected';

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

export interface InvitationMeetingResult {
  meetingAt: string; // 오프셋 포함 ISO 8601 (예: 2026-12-01T13:00:00+09:00)
  location: string;
  restaurant: string;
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
      // 없는 공고·초대(404), 받지 않는 값(400): 같은 값으로 다시 보내도 실패한다(리뷰 S7)
      if (err.response?.status === 404 || err.response?.status === 400)
        throw new RoomClosedError(
          err.response.data?.message ??
            `Room result rejected (${err.response.status})`,
          err.response.status,
        );
      throw classifySaveError(e);
    }
  }

  /** contracts/meeting-result.md */
  async saveConfirmedRestaurant(
    postId: string,
    restaurant: string,
  ): Promise<{ restaurant: string } | undefined> {
    return this.postRoomResult<{ restaurant: string }>(
      '/api/v1/meetings/' + encodeURIComponent(postId) + '/result',
      { restaurant },
    );
  }

  /** contracts/invitation-result.md */
  async saveInvitationResult(
    invitationId: string,
    result: InvitationMeetingResult,
  ): Promise<InvitationMeetingResult | undefined> {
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
