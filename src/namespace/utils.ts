import { UnauthorizedException } from '@nestjs/common';
import { Socket } from 'socket.io';
import type { UserInfo } from 'src/domain/common/types';
import { JwtService } from '@nestjs/jwt';
import { TokenDto } from 'src/domain/common/types/jwt';
import {
  MEMBER_RECHECK_MS,
  type MemberStatusChecker,
} from 'src/domain/common/member-status';

// ===== 컨텍스트 =====
export const getWsCtx = (client: Socket) => {
  const data = client.data as {
    userId?: string;
    username?: string;
    roomId?: string;
  };
  const userInfo: Partial<UserInfo> = {
    userId: data.userId,
    username: data.username,
  };
  const roomId = data.roomId;
  const logPrefix = `[room:${roomId ?? '-'}][user:${userInfo?.userId ?? '-'}]`;
  return { userInfo, roomId, logPrefix };
};

// ===== 토큰 검증 =====
export const verifyToken = (
  token: string,
  jwtService: JwtService,
): TokenDto => {
  try {
    const verify = jwtService.verify<TokenDto & { typ?: string }>(token, {
      secret: process.env.JWT_SECRET,
      algorithms: ['HS256', 'HS384', 'HS512'],
    });
    // 리프레시 토큰(typ:"refresh", 같은 키·sub)과 만료 없는 토큰은 받지 않는다(재리뷰 R2-4).
    // Spring 처럼 typ 가 있는 토큰은 모두 access 가 아니다. sub 가 없으면 사용자를 알 수 없다
    if (
      !verify ||
      verify.typ !== undefined ||
      typeof verify.exp !== 'number' ||
      typeof verify.sub !== 'string' ||
      verify.sub.length === 0
    ) {
      throw new UnauthorizedException('인증이 유효하지 않습니다.');
    }
    return verify;
  } catch {
    // const errorMessage =
    //   error instanceof Error ? error.message : 'Unknown error';
    // logger.error(`Token verification failed: ${errorMessage}`);
    throw new UnauthorizedException('인증이 유효하지 않습니다.');
  }
};

// ===== 토큰 만료 =====
/**
 * 토큰이 만료되는 시각에 연결을 닫는다. 토큰은 연결할 때만 검사하므로, 닫지 않으면 만료된 뒤에도 채팅·투표가 된다.
 * 전송 계층을 닫으면 Client 는 다시 연결하다 Unauthorized 를 받고 토큰을 새로 받아 다시 붙는다.
 * 연결이 먼저 끊기면 타이머를 지운다.
 */
export function closeWhenTokenExpires(
  socket: Socket,
  exp: number,
  now: number = Date.now(),
): void {
  // setTimeout 은 2^31-1 ms 를 넘기면 바로 실행된다
  const delay = Math.min(Math.max(exp * 1000 - now, 0), 2 ** 31 - 1);
  const timer = setTimeout(() => socket.conn.close(), delay);
  timer.unref?.();
  socket.conn.once('close', () => clearTimeout(timer));
}

// ===== 방 입장 검증 =====
/** 소켓 미들웨어가 쓰는 방 저장소의 일부 */
export interface RoomAdmission {
  canJoin(roomId: string, userId: string): boolean;
  ensureRestored(roomId: string): Promise<'ok' | 'unavailable'>;
  isFinished(roomId: string, userId: string): boolean;
}

/**
 * 방 참여를 확인하고 소켓을 방에 넣는다.
 * - 기동 때 전체 복원이 실패했으면 이 방의 스냅샷을 먼저 읽는다(리뷰 S3-(4)).
 * - 이미 끝난 방이면 Forbidden 대신 'Room finished' 와 data.reason='room-finished' 를 준다.
 *   Client 는 결과(내 밥약) 화면으로 보낸다(재리뷰 R2-6, contracts/socket-followups.md §3).
 */
export async function admitToRoom(
  store: RoomAdmission,
  socket: Socket,
  roomId: string,
  userId: string,
  next: (err?: Error) => void,
): Promise<void> {
  const pending = () => {
    // 일시적이다. Client 는 Forbidden 처럼 영구 거절로 보지 말고 다시 연결한다(후속 리뷰 FU-7)
    const err = new Error('Room check failed') as Error & { data?: unknown };
    err.data = { reason: 'restore-pending', retryable: true };
    return err;
  };
  try {
    if (
      !store.canJoin(roomId, userId) &&
      (await store.ensureRestored(roomId)) === 'unavailable'
    )
      return next(pending());
    if (!store.canJoin(roomId, userId)) {
      if (store.isFinished(roomId, userId)) {
        const err = new Error('Room finished') as Error & { data?: unknown };
        err.data = { reason: 'room-finished', roomId: roomId.split(':')[1] };
        return next(err);
      }
      return next(new Error('Forbidden: not a room member'));
    }
    (socket.data as { roomId?: string }).roomId = roomId;
    await socket.join(roomId);
    next();
  } catch {
    next(pending());
  }
}

// ===== 회원 상태 =====
/** 정지·탈퇴·모든 기기 로그아웃한 회원. Client 는 'Unauthorized' 로 시작하면 연결 거부로 본다(isDeniedConnectError). 로그아웃은 다음 Spring API 응답(401/403)에서 일어난다 */
export const MEMBER_NOT_ACTIVE = 'Unauthorized: member not active';

/** Spring 에 회원 상태를 물어본 뒤 방에 넣는다. Spring 이 답하지 않으면 막지 않는다 */
export async function admitActiveMember(
  checker: Pick<MemberStatusChecker, 'check'>,
  token: string,
  store: RoomAdmission,
  socket: Socket,
  roomId: string,
  userId: string,
  next: (err?: Error) => void,
): Promise<void> {
  if ((await checker.check(token)) === 'revoked')
    return next(new Error(MEMBER_NOT_ACTIVE));
  return admitToRoom(store, socket, roomId, userId, next);
}

/**
 * 열린 연결도 주기적으로 회원 상태를 다시 본다. 정지·로그아웃되면 연결을 끊는다.
 * 연결이 끊기면 타이머를 지운다.
 */
export function watchMemberStatus(
  socket: Socket,
  checker: Pick<MemberStatusChecker, 'check'>,
  everyMs: number = MEMBER_RECHECK_MS,
): void {
  const auth = socket.handshake?.auth as Record<string, unknown> | undefined;
  const token = typeof auth?.token === 'string' ? auth.token : undefined;
  if (!token || !socket.connected) return;
  const timer = setInterval(() => {
    if (!socket.connected) return clearInterval(timer);
    void checker.check(token).then((r) => {
      if (r !== 'revoked' || !socket.connected) return;
      socket.emit('session-revoked', {
        reason: 'member-not-active',
        message: '로그인 정보가 바뀌어 연결을 끊었어요. 다시 로그인해 주세요.',
      });
      socket.disconnect(true);
    });
  }, everyMs);
  timer.unref?.();
  socket.once('disconnect', () => clearInterval(timer));
}
