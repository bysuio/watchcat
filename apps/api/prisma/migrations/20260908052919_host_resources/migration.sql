-- CreateTable
CREATE TABLE "HostStatus" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,
    "agentVersion" TEXT,
    "hostname" TEXT,
    "uptimeSeconds" INTEGER,
    "load1" REAL,
    "load5" REAL,
    "load15" REAL,
    "cpuCount" INTEGER,
    "cpuPercent" REAL,
    "memoryTotalBytes" REAL,
    "memoryAvailableBytes" REAL,
    "memoryPercent" REAL,
    "swapTotalBytes" REAL,
    "swapFreeBytes" REAL,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "HostDisk" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "device" TEXT NOT NULL DEFAULT '',
    "fstype" TEXT NOT NULL DEFAULT '',
    "totalBytes" REAL NOT NULL DEFAULT 0,
    "usedBytes" REAL NOT NULL DEFAULT 0,
    "availableBytes" REAL NOT NULL DEFAULT 0,
    "percent" REAL NOT NULL DEFAULT 0,
    "checkedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "HostMetric" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cpuPercent" REAL,
    "memoryPercent" REAL,
    "diskPercent" REAL,
    "load1" REAL
);

-- CreateIndex
CREATE UNIQUE INDEX "HostStatus_host_key" ON "HostStatus"("host");

-- CreateIndex
CREATE UNIQUE INDEX "HostDisk_host_path_key" ON "HostDisk"("host", "path");

-- CreateIndex
CREATE INDEX "HostMetric_host_at_idx" ON "HostMetric"("host", "at");

-- CreateIndex
CREATE INDEX "HostMetric_at_idx" ON "HostMetric"("at");
