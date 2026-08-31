-- CreateTable
CREATE TABLE "CertStatus" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 443,
    "ok" BOOLEAN NOT NULL DEFAULT false,
    "issuer" TEXT,
    "subject" TEXT,
    "altNames" TEXT,
    "notBefore" DATETIME,
    "notAfter" DATETIME,
    "daysLeft" INTEGER,
    "error" TEXT,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "ContainerStatus" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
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

-- CreateTable
CREATE TABLE "ContainerEvent" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "containerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "TrafficBucket" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "target" TEXT NOT NULL,
    "bucketStart" DATETIME NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "s2xx" INTEGER NOT NULL DEFAULT 0,
    "s3xx" INTEGER NOT NULL DEFAULT 0,
    "s4xx" INTEGER NOT NULL DEFAULT 0,
    "s5xx" INTEGER NOT NULL DEFAULT 0,
    "bytes" REAL NOT NULL DEFAULT 0,
    "avgMs" REAL NOT NULL DEFAULT 0,
    "p95Ms" REAL NOT NULL DEFAULT 0,
    "maxMs" REAL NOT NULL DEFAULT 0
);

-- CreateTable
CREATE TABLE "Alert" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "kind" TEXT NOT NULL,
    "targetKey" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "state" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" DATETIME,
    "resolvedAt" DATETIME
);

-- CreateIndex
CREATE UNIQUE INDEX "CertStatus_host_port_key" ON "CertStatus"("host", "port");

-- CreateIndex
CREATE UNIQUE INDEX "ContainerStatus_name_key" ON "ContainerStatus"("name");

-- CreateIndex
CREATE INDEX "ContainerEvent_createdAt_idx" ON "ContainerEvent"("createdAt");

-- CreateIndex
CREATE INDEX "TrafficBucket_bucketStart_idx" ON "TrafficBucket"("bucketStart");

-- CreateIndex
CREATE UNIQUE INDEX "TrafficBucket_target_bucketStart_key" ON "TrafficBucket"("target", "bucketStart");

-- CreateIndex
CREATE INDEX "Alert_createdAt_idx" ON "Alert"("createdAt");

-- CreateIndex
CREATE INDEX "Alert_fingerprint_resolvedAt_idx" ON "Alert"("fingerprint", "resolvedAt");

-- CreateIndex
CREATE INDEX "Alert_kind_targetKey_idx" ON "Alert"("kind", "targetKey");
