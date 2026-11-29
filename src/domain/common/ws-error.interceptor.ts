import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable, EMPTY } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Socket } from 'socket.io';
import { MESSAGE_METADATA } from '@nestjs/websockets/constants';

export const WS_ERROR_EVENT = 'ws:errorEvent';
export const WS_SERVER_ERROR_EVENT = 'action-rejected';
export const WS_SERVER_ERROR_MESSAGE =
  '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
export const WsErrorEvent = (event: string) =>
  SetMetadata(WS_ERROR_EVENT, event);
@Injectable()
export class WsErrorInterceptor implements NestInterceptor {
  private readonly logger = new Logger('WsError');

  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'ws') {
      return next.handle();
    }

    const client = context.switchToWs().getClient<Socket>();
    const roomId = client?.data?.roomId;
    const userId = client?.data?.userId;

    const handler = context.getHandler?.();
    const event =
      (handler && this.reflector.get<string>(MESSAGE_METADATA, handler)) ||
      handler?.name ||
      'unknown';

    return next.handle().pipe(
      catchError((err) => {
        const message = err?.message ?? 'Unknown error';
        this.logger.error(
          `[room:${roomId ?? '-'}][user:${userId ?? '-'}][event:${event}] ${message}`,
        );

        // 전에는 요청과 같은 이벤트 이름(예: chat-message)으로 {ok:false, message}를 보내
        // Client 가 채팅 한 줄·상태로 받아들였다(#66). 원래 오류 문장(방 ID·영어)은 로그에만 남기고,
        // Client 가 이미 안내로 띄우는 action-rejected 모양으로 보낸 사람에게만 보낸다.
        client.emit(WS_SERVER_ERROR_EVENT, {
          reason: 'server-error',
          event,
          message: WS_SERVER_ERROR_MESSAGE,
        });

        // 기본 'exception' 이벤트를 막고 종료
        return EMPTY;
      }),
    );
  }
}
