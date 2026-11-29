import { Injectable, LoggerService, Logger } from '@nestjs/common';

/** bind() 로 로그 앞에 붙이는 소켓 정보 */
export type WsCtx = {
  ns?: string;
  event?: string;
  sid?: string;
  roomId?: string;
  userId?: string;
  gateway?: string;
  handler?: string;
};

function prefix(ctx: WsCtx) {
  const parts = [
    ctx.ns && `ns:${ctx.ns}`,
    ctx.event && `evt:${ctx.event}`,
    ctx.sid && `sid:${ctx.sid}`,
    ctx.roomId && `room:${ctx.roomId}`,
    ctx.userId && `user:${ctx.userId}`,
  ].filter(Boolean);
  return parts.length ? `[${parts.join('][')}] ` : '';
}

@Injectable()
export class WsLogger implements LoggerService {
  private base = new Logger('WS');

  log(message: any) {
    this.base.log(`${message}`);
  }
  error(message: any, trace?: string) {
    this.base.error(`${message}`, trace);
  }
  warn(message: any) {
    this.base.warn(`${message}`);
  }
  debug(message: any) {
    this.base.debug(`${message}`);
  }
  verbose(message: any) {
    this.base.verbose(`${message}`);
  }

  // 필요 시 가져다 쓸 수 있는 헬퍼 (컨텍스트 없는 곳에서 바인딩)
  bind(bindCtx: WsCtx) {
    return {
      log: (m: any) => this.base.log(`${prefix(bindCtx)}${m}`),
      warn: (m: any) => this.base.warn(`${prefix(bindCtx)}${m}`),
      error: (m: any) => this.base.error(`${prefix(bindCtx)}${m}`),
      debug: (m: any) => this.base.debug(`${prefix(bindCtx)}${m}`),
    };
  }
}
