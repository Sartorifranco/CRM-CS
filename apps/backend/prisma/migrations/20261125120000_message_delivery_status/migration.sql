-- CreateEnum
CREATE TYPE "MessageDeliveryStatus" AS ENUM ('pending', 'sent', 'failed');

-- AlterTable
ALTER TABLE "Message" ADD COLUMN "deliveryStatus" "MessageDeliveryStatus";
ALTER TABLE "Message" ADD COLUMN "deliveryError" TEXT;
ALTER TABLE "Message" ADD COLUMN "deliverySubject" TEXT;
