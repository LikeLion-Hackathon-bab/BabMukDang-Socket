import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { Logger, ValidationPipe } from '@nestjs/common';
import { AllExceptionsFilter } from './domain/common/http-error.filter';
import { clientOrigins } from './cors-origins';
import { createAppLogger } from './domain/common/logger/app-logger';
import { applyHttpTimeouts } from './http-timeouts';
import type { Server } from 'node:http';
import { socketToSpringKey, springToSocketKeys } from './internal-keys';

async function bootstrap() {
  // 운영은 JSON 한 줄 로그, 개발은 Nest 기본 글자 로그. LOG_LEVEL·LOG_FORMAT 으로 바꾼다(app-logger.ts)
  const app = await NestFactory.create(AppModule, {
    logger: createAppLogger(),
  });
  const logger = new Logger('Bootstrap');
  // Spring 과 같은 키가 없으면 방 생성·나가기·결과 저장이 모두 403 이 된다(리뷰 S9). 값은 기록하지 않는다
  // 방향별 키(RX-6)가 없으면 ROOM_RESULT_KEY 로 대신 쓴다. 둘 다 없을 때만 알린다
  if (!socketToSpringKey() || springToSocketKeys().length === 0)
    logger.error(
      'SOCKET_TO_SPRING_KEY·SPRING_TO_SOCKET_KEY(또는 ROOM_RESULT_KEY)가 비어 있습니다. Spring 과 같은 값을 함께 배포해야 대기실이 만들어집니다.',
    );
  // 비어 있으면 모든 방의 완료 저장이 'not configured' 로 실패해 finish 로 가지 못한다(재리뷰 R2-13)
  if (!process.env.SPRING_API_SERVER?.trim())
    logger.error(
      'SPRING_API_SERVER 가 비어 있습니다. 결과 저장이 모두 실패합니다. 예: http://application:8080/api/v1',
    );
  const configService = app.get(ConfigService);

  app.useGlobalFilters(new AllExceptionsFilter());
  // SIGTERM(배포·재시작) 시 대기 중인 방 상태 스냅샷을 쓰고 Redis 연결을 닫는다
  app.enableShutdownHooks();

  // HTTP 요청(대기실 생성·업로드) 검사. 소켓 이벤트에는 걸리지 않는다(소켓 입력 검사는 ws-payload.ts)
  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  );

  // CORS 설정
  app.enableCors({
    origin: clientOrigins(),
    credentials: true,
    exposedHeaders: ['Authorization'],
  });

  const port = configService.get<number>('PORT') ?? 3000;
  const host = configService.get<string>('BIND_ADDRESS') ?? '0.0.0.0';
  // Caddy 가 다시 쓰는 쉬는 연결을 Node 가 먼저 닫지 않게 한다(http-timeouts.ts)
  applyHttpTimeouts(app.getHttpServer() as Server);
  await app.listen(port, host);
  logger.log(`HTTP·Socket.IO listening on ${host}:${port}`);
}
void bootstrap();
