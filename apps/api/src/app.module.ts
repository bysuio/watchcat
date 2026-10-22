import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { AlertsModule } from './alerts/alerts.module.js';
import { AppController } from './app.controller.js';
import { WatchcatConfigModule } from './config/config.module.js';
import { DiscordModule } from './discord/discord.module.js';
import { DockerModule } from './docker/docker.module.js';
import { HostsModule } from './hosts/hosts.module.js';
import { MaintenanceModule } from './maintenance/maintenance.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { SslModule } from './ssl/ssl.module.js';
import { SystemModule } from './system/system.module.js';
import { TrafficModule } from './traffic/traffic.module.js';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    WatchcatConfigModule,
    PrismaModule,
    HostsModule,
    AlertsModule,
    SslModule,
    DockerModule,
    SystemModule,
    TrafficModule,
    MaintenanceModule,
    DiscordModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
