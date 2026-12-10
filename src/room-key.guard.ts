import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { keyMatches, springToSocketKeys } from './internal-keys';

/** Spring → Socket 서버 간 호출만 받는다. SPRING_TO_SOCKET_KEY(없으면 ROOM_RESULT_KEY)와 상수 시간 비교(RX-6). */
@Injectable()
export class RoomKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const key = context.switchToHttp().getRequest<Request>().get('X-Room-Key');
    return keyMatches(key, springToSocketKeys());
  }
}
