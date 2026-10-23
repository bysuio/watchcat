-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_CertStatus" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL,
    "port" INTEGER NOT NULL DEFAULT 443,
    "via" TEXT NOT NULL DEFAULT '',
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
INSERT INTO "new_CertStatus" ("altNames", "checkedAt", "daysLeft", "error", "host", "id", "issuer", "notAfter", "notBefore", "ok", "port", "subject") SELECT "altNames", "checkedAt", "daysLeft", "error", "host", "id", "issuer", "notAfter", "notBefore", "ok", "port", "subject" FROM "CertStatus";
DROP TABLE "CertStatus";
ALTER TABLE "new_CertStatus" RENAME TO "CertStatus";
CREATE UNIQUE INDEX "CertStatus_host_port_via_key" ON "CertStatus"("host", "port", "via");
CREATE TABLE "new_TrafficBucket" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "host" TEXT NOT NULL DEFAULT '',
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
INSERT INTO "new_TrafficBucket" ("avgMs", "bucketStart", "bytes", "id", "maxMs", "p95Ms", "requests", "s2xx", "s3xx", "s4xx", "s5xx", "target") SELECT "avgMs", "bucketStart", "bytes", "id", "maxMs", "p95Ms", "requests", "s2xx", "s3xx", "s4xx", "s5xx", "target" FROM "TrafficBucket";
DROP TABLE "TrafficBucket";
ALTER TABLE "new_TrafficBucket" RENAME TO "TrafficBucket";
CREATE INDEX "TrafficBucket_bucketStart_idx" ON "TrafficBucket"("bucketStart");
CREATE UNIQUE INDEX "TrafficBucket_host_target_bucketStart_key" ON "TrafficBucket"("host", "target", "bucketStart");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
