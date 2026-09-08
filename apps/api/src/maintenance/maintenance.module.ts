import { Module } from '@nestjs/common';
import { DockerModule } from '../docker/docker.module.js';
import { MaintenanceService } from './maintenance.service.js';

@Module({ imports: [DockerModule], providers: [MaintenanceService] })
export class MaintenanceModule {}
