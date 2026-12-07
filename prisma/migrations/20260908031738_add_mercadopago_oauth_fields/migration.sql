-- AlterTable
ALTER TABLE "users" ADD COLUMN     "mpAccessToken" TEXT,
ADD COLUMN     "mpConnectedAt" TIMESTAMP(3),
ADD COLUMN     "mpRefreshToken" TEXT,
ADD COLUMN     "mpTokenExpiresAt" TIMESTAMP(3),
ADD COLUMN     "mpUserId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_mpUserId_key" ON "users"("mpUserId");

