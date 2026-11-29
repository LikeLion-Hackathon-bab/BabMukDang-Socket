import { Global, Module } from '@nestjs/common';
import { WsLogger } from './ws-logger.service';

@Global()
@Module({
  providers: [WsLogger],
  exports: [WsLogger],
})
export class LoggerModule {}
