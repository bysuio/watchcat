-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_ContainerEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL DEFAULT 'local',
    "containerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_ContainerEvent" ("containerId", "createdAt", "from", "id", "name", "to") SELECT "containerId", "createdAt", "from", "id", "name", "to" FROM "ContainerEvent";
DROP TABLE "ContainerEvent";
ALTER TABLE "new_ContainerEvent" RENAME TO "ContainerEvent";
CREATE INDEX "ContainerEvent_createdAt_idx" ON "ContainerEvent"("createdAt");
CREATE TABLE "new_ContainerStatus" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL DEFAULT 'local',
    "name" TEXT NOT NULL,
    "containerId" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "health" TEXT NOT NULL DEFAULT 'none',
    "ok" BOOLEAN NOT NULL DEFAULT true,
    "startedAt" DATETIME,
    "restartCount" INTEGER NOT NULL DEFAULT 0,
    "failStreak" INTEGER NOT NULL DEFAULT 0,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_ContainerStatus" ("checkedAt", "containerId", "failStreak", "health", "id", "image", "name", "ok", "restartCount", "startedAt", "state") SELECT "checkedAt", "containerId", "failStreak", "health", "id", "image", "name", "ok", "restartCount", "startedAt", "state" FROM "ContainerStatus";
DROP TABLE "ContainerStatus";
ALTER TABLE "new_ContainerStatus" RENAME TO "ContainerStatus";
CREATE UNIQUE INDEX "ContainerStatus_host_name_key" ON "ContainerStatus"("host", "name");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
