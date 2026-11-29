import { Reflector } from '@nestjs/core';
import { MESSAGE_METADATA } from '@nestjs/websockets/constants';
import { lastValueFrom, throwError } from 'rxjs';
import {
  WS_SERVER_ERROR_MESSAGE,
  WsErrorInterceptor,
} from './ws-error.interceptor';

/** #66: 처리 중 오류는 요청과 같은 이벤트 이름이 아니라 action-rejected 로 보낸다. */
describe('WsErrorInterceptor', () => {
  function run(err: unknown) {
    const emit = jest.fn();
    const client = { data: { roomId: 'announcement:1', userId: '7' }, emit };
    const handler = function onChatMessage() {};
    Reflect.defineMetadata(MESSAGE_METADATA, 'chat-message', handler);
    const context = {
      getType: () => 'ws',
      switchToWs: () => ({ getClient: () => client }),
      getHandler: () => handler,
    } as any;
    const interceptor = new WsErrorInterceptor(new Reflector());
    const out = interceptor.intercept(context, {
      handle: () => throwError(() => err),
    });
    return { out, emit };
  }

  it('보낸 사람에게만 action-rejected(server-error)를 보내고 원래 문장은 숨긴다', async () => {
    const { out, emit } = run(new Error('[announcement:1] Room not found'));
    await lastValueFrom(out, { defaultValue: undefined });

    expect(emit).toHaveBeenCalledTimes(1);
    const [event, payload] = emit.mock.calls[0];
    expect(event).toBe('action-rejected');
    expect(event).not.toBe('chat-message');
    expect(payload).toEqual({
      reason: 'server-error',
      event: 'chat-message',
      message: WS_SERVER_ERROR_MESSAGE,
    });
    expect(JSON.stringify(payload)).not.toContain('Room not found');
  });

  it('ws 가 아니면 건드리지 않는다', () => {
    const next = { handle: jest.fn(() => 'passthrough' as any) };
    const ctx = { getType: () => 'http' } as any;
    expect(new WsErrorInterceptor(new Reflector()).intercept(ctx, next)).toBe(
      'passthrough',
    );
  });
});
