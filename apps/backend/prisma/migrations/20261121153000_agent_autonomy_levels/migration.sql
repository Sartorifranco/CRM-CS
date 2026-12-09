-- CreateEnum
CREATE TYPE "AgentAutonomyLevel" AS ENUM ('auto_resolve', 'requires_approval', 'always_escalate');

-- AlterTable
ALTER TABLE "AgentProfile" ADD COLUMN "autonomyLevel" "AgentAutonomyLevel" NOT NULL DEFAULT 'auto_resolve';

-- CreateTable
CREATE TABLE "PendingAiReply" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "agentProfileId" UUID,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PendingAiReply_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PendingAiReply_conversationId_key" ON "PendingAiReply"("conversationId");

-- CreateIndex
CREATE INDEX "PendingAiReply_tenantId_idx" ON "PendingAiReply"("tenantId");

-- AddForeignKey
ALTER TABLE "PendingAiReply" ADD CONSTRAINT "PendingAiReply_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PendingAiReply" ADD CONSTRAINT "PendingAiReply_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PendingAiReply" ADD CONSTRAINT "PendingAiReply_agentProfileId_fkey" FOREIGN KEY ("agentProfileId") REFERENCES "AgentProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
