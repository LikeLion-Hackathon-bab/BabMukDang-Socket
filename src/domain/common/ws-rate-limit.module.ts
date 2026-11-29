import { Global, Module } from '@nestjs/common';
import { WsRateLimiter } from './ws-rate-limit';

/** 두 네임스페이스(공고·초대)가 같은 사용자 버킷을 쓰도록 하나만 만든다 */
@Global()
@Module({
  providers: [
    { provide: WsRateLimiter, useFactory: () => new WsRateLimiter() },
  ],
  exports: [WsRateLimiter],
})
export class WsRateLimitModule {}
