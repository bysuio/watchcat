import { Global, Module } from '@nestjs/common';
import { WatchcatConfigService } from './config.service.js';

@Global()
@Module({
  providers: [WatchcatConfigService],
  exports: [WatchcatConfigService],
})
export class WatchcatConfigModule {}
