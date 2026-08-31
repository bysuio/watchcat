import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  // The dashboard is served from a different origin in development (`pnpm dev`), and from the
  // same host behind nginx in production, so a permissive CORS policy costs nothing here:
  // watchcat exposes read-only monitoring data on a private network.
  app.enableCors({ origin: true });

  // Required so onModuleDestroy runs: the traffic service flushes its in-memory minute on exit.
  app.enableShutdownHooks();

  const port = Number(process.env.PORT) || 4000;
  await app.listen(port, '0.0.0.0');
  new Logger('Bootstrap').log(`watchcat api listening on http://0.0.0.0:${port}`);
}

void bootstrap();
