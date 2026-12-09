import type { RoomStoreService } from '../services/room.service';

/** 30초, 1분, 1분 30초 */
export const durationLabel = (ms: number): string => {
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  if (m === 0) return `${sec}초`;
  return sec === 0 ? `${m}분` : `${m}분 ${sec}초`;
};

/** ready-state-changed 값. reset 이면 모두의 준비가 풀린 직후라 0 으로 보낸다 */
export function readyStateOf(
  roomService: RoomStoreService,
  roomId: string,
  reset = false,
) {
  return {
    readyCount: reset ? 0 : roomService.getParticipantReadyCount(roomId),
    participantCount: roomService.getParticipantCount(roomId),
  };
}

/** stage-changed·stage-timer 에 담는 단계 번호와 마감 정보 */
export function stageClockOf(roomService: RoomStoreService, roomId: string) {
  const t = roomService.getStageTimer(roomId);
  return {
    stageSeq: t.stageSeq,
    deadlineAt: t.deadlineAt,
    serverNow: t.serverNow,
    extended: t.extended,
    extendMs: t.extendMs,
    extendsLeft: t.extendsLeft,
    extendMax: t.extendMax,
    extendPerUser: t.extendPerUser,
    extendedByUser: t.extendedByUser,
    durationMs: t.durationMs,
  };
}
