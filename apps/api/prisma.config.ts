import { defineConfig } from 'prisma/config';

/**
 * Prisma 7 keeps the connection URL out of schema.prisma. The default below is what makes
 * `docker compose up` work with no environment variables at all: the database is a file inside
 * the mounted `data/` volume.
 */
export const DATABASE_URL = process.env.DATABASE_URL ?? 'file:./data/watchcat.db';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: DATABASE_URL },
});
