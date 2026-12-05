import {
  BadRequestException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  AllExceptionsFilter,
  INTERNAL_ERROR_MESSAGE,
  INVALID_REQUEST_MESSAGE,
} from './http-error.filter';

/** #67: 응답 message 에 내부 오류 문장·영어 문장이 나가지 않는다. */
describe('AllExceptionsFilter', () => {
  function run(exception: unknown) {
    const json = jest.fn();
    const res = { status: jest.fn(() => ({ json })) };
    const host = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({
          originalUrl: '/uploads/presign-article',
          method: 'POST',
        }),
      }),
    } as any;
    new AllExceptionsFilter().catch(exception, host);
    return {
      status: (res.status.mock.calls[0] as any)[0],
      body: json.mock.calls[0][0],
    };
  }

  it('일반 Error 는 500 공통 문구, 원래 문장은 숨긴다', () => {
    const { status, body } = run(new Error('Restaurant search failed (502)'));
    expect(status).toBe(500);
    expect(body.message).toBe(INTERNAL_ERROR_MESSAGE);
  });

  it('ValidationPipe 영어 배열은 400 공통 문구', () => {
    const { status, body } = run(
      new BadRequestException(['contentType must be a string']),
    );
    expect(status).toBe(400);
    expect(body.message).toBe(INVALID_REQUEST_MESSAGE);
  });

  it('Nest 기본 404 영어 문장도 바꾼다', () => {
    const { status, body } = run(new NotFoundException('Cannot GET /nope'));
    expect(status).toBe(404);
    expect(body.message).toBe('요청한 주소를 찾을 수 없어요.');
  });

  it('직접 적은 한국어 문장은 그대로', () => {
    const { status, body } = run(
      new UnauthorizedException('인증이 필요합니다.'),
    );
    expect(status).toBe(401);
    expect(body.message).toBe('인증이 필요합니다.');
  });

  it('4xx 는 WARN 한 줄, 5xx 만 ERROR', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    run(new NotFoundException('Cannot GET /terraform.tfstate'));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    run(new Error('boom'));
    expect(error).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    error.mockRestore();
  });
});
