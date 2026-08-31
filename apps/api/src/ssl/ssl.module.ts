import { Module } from '@nestjs/common';
import { SslController } from './ssl.controller.js';
import { SslService } from './ssl.service.js';

@Module({
  controllers: [SslController],
  providers: [SslService],
})
export class SslModule {}
