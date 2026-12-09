-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "pendingCheckout" JSONB,
ADD COLUMN     "pendingPreapprovalId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Subscription_pendingPreapprovalId_key" ON "Subscription"("pendingPreapprovalId");

-- DropIndex
DROP INDEX "Message_conversationId_idx";

-- CreateIndex
CREATE INDEX "Message_tenantId_externalId_idx" ON "Message"("tenantId", "externalId");

-- CreateIndex
CREATE INDEX "Message_conversationId_createdAt_idx" ON "Message"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "Conversation_tenantId_lastMessageAt_idx" ON "Conversation"("tenantId", "lastMessageAt");
