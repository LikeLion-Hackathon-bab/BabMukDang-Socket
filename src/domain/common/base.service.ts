import { Injectable } from '@nestjs/common';
import { RoomStoreService } from '../room/services/room.service';

/**
 * 서비스의  기본 추상 클래스
 */
@Injectable()
export abstract class BaseService<T> {
  constructor(protected readonly roomStore: RoomStoreService) {}

  /**
   * 현재 단계의 상태를 가져옵니다
   */
  abstract getStepState(roomId: string): Promise<T | undefined> | T | undefined;

  /**
   * 단계 상태를 업데이트합니다
   */
  abstract updateStepState(
    roomId: string,
    updateFn: (state: T) => void,
  ): Promise<T> | T;

  /**
   * 단계 상태를 초기화합니다
   */
  abstract initializeStep(roomId: string): Promise<T> | T;

  /**
   * 방의 참여자 수를 가져옵니다
   */
  protected getParticipantCount(roomId: string): number {
    return this.roomStore.getParticipantCount(roomId);
  }

  /**
   * 방의 참여자 목록을 가져옵니다
   */
  protected getParticipants(roomId: string) {
    return this.roomStore.getParticipants(roomId);
  }

  /**
   * 방의 버전을 증가시킵니다
   */
  protected bumpVersion(roomId: string): void {
    const room = this.roomStore.getRoom(roomId);
    if (room) {
      this.roomStore.bump(room);
    }
  }

  /**
   * 에러를 로깅하고 던집니다
   */
  protected throwError(message: string, roomId?: string): never {
    const errorMessage = roomId ? `[${roomId}] ${message}` : message;
    throw new Error(errorMessage);
  }
}
