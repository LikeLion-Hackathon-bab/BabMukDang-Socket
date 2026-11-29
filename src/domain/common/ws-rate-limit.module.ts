import { Global, Module } from '@nestjs/common';
import { WsRateLimiter } from './ws-rate-limit';
import { MemberStatusChecker } from './member-status';

/** 두 네임스페이스(공고·초대)가 같은 사용자 버킷을 쓰도록 하나만 만든다 */
@Global()
@Module({
  providers: [
    { provide: WsRateLimiter, useFactory: () => new WsRateLimiter() },
    // 소켓과 업로드 서명이 같은 회원 상태 캐시를 쓴다
    {
      provide: MemberStatusChecker,
      useFactory: () => new MemberStatusChecker(),
    },
  ],
  exports: [WsRateLimiter, MemberStatusChecker],
})
export class WsRateLimitModule {}
