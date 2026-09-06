import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: false });

  // No CORS on purpose: the dashboard proxies /api/* server-side (apps/web/app/api/[...path]),
  // in development and production alike, so no browser ever calls this port cross-origin.
  // Reflecting any origin would only let a stray web page poke an unauthenticated API.

  // Required so onModuleDestroy runs: the traffic service flushes its in-memory minute on exit.
  app.enableShutdownHooks();

  const port = Number(process.env.PORT) || 4000;
  await app.listen(port, '0.0.0.0');
  new Logger('Bootstrap').log(`watchcat api listening on http://0.0.0.0:${port}`);
}

void bootstrap();
