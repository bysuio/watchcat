import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from '../generated/prisma/client.js';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DATABASE_URL = process.env.DATABASE_URL ?? 'file:./data/watchcat.db';

/** `file:./data/watchcat.db` -> an absolute filesystem path. `:memory:` passes through. */
function toFilePath(url: string): string {
  if (url === ':memory:') return url;
  return resolve(url.replace(/^file:/, ''));
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private static readonly logger = new Logger(PrismaService.name);

  constructor() {
    const path = toFilePath(DATABASE_URL);
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

    super({
      adapter: new PrismaBetterSqlite3({ url: path, timeout: 5_000 }),
    });

    PrismaService.logger.log(`SQLite database: ${path}`);
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
    // WAL lets the dashboard read while the per-minute traffic flush writes.
    await this.$executeRawUnsafe('PRAGMA journal_mode = WAL;');
    await this.$executeRawUnsafe('PRAGMA synchronous = NORMAL;');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
