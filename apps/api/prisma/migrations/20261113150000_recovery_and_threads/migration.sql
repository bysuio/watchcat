-- AlterTable
ALTER TABLE "ContainerStatus" ADD COLUMN "okStreak" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Alert" ADD COLUMN "threadId" TEXT;
