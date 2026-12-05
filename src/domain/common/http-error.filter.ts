import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

export const INTERNAL_ERROR_MESSAGE =
  '일시적인 오류가 발생했어요. 잠시 후 다시 시도해 주세요.';
export const INVALID_REQUEST_MESSAGE = '요청 값이 올바르지 않아요.';
const HANGUL = /[가-힣]/;

/** 상태별 공통 문구. 직접 적은 한국어 문장이 없을 때 쓴다 */
export function defaultMessage(status: number): string {
  if (status >= 500) return INTERNAL_ERROR_MESSAGE;
  if (status === 401) return '로그인이 필요해요.';
  if (status === 403) return '접근 권한이 없어요.';
  if (status === 404) return '요청한 주소를 찾을 수 없어요.';
  return INVALID_REQUEST_MESSAGE;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    // HttpException 이 아닌 예외의 문장(내부 오류·외부 API 응답)은 응답에 넣지 않고 로그에만 남긴다(#67)
    let message: string = INTERNAL_ERROR_MESSAGE;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const response = exception.getResponse();
      const raw =
        typeof response === 'string' ? response : (response as any)?.message;
      // ValidationPipe 는 class-validator 영어 문장 배열을, Nest 기본 예외는 "Cannot GET /x" 같은 영어를 준다.
      // 직접 적은 한국어 문장만 그대로 보내고 나머지는 상태별 공통 문구로 바꾼다
      message =
        typeof raw === 'string' && HANGUL.test(raw)
          ? raw
          : defaultMessage(status);
    }

    // 4xx 는 잘못된 요청(바깥 스캐너의 없는 주소 포함)이라 한 줄 WARN 만 남긴다.
    // 전부 ERROR + 스택으로 남기면 진짜 서버 오류가 묻힌다. 5xx 와 모르는 예외만 ERROR.
    if (Number(status) < 500) {
      this.logger.warn(`${req.method} ${req.path ?? ''} -> ${status}`);
    } else {
      this.logger.error(exception);
    }

    res.status(status).json({
      success: false,
      path: req.originalUrl,
      method: req.method,
      statusCode: status,
      message,
      timestamp: new Date().toISOString(),
    });
  }
}
