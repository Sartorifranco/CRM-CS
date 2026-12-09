-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Conversation" ADD COLUMN "escalationReason" TEXT;
ALTER TABLE "Conversation" ADD COLUMN "escalatedAt" TIMESTAMP(3);

-- Las conversaciones que ya existían nacen con la fecha del primer mensaje.
UPDATE "Conversation" AS c
SET "createdAt" = first_message.min_created
FROM (
    SELECT "conversationId", MIN("createdAt") AS min_created
    FROM "Message"
    GROUP BY "conversationId"
) AS first_message
WHERE c."id" = first_message."conversationId";

-- CreateIndex
CREATE INDEX "Conversation_tenantId_createdAt_idx" ON "Conversation"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "Conversation_tenantId_escalatedAt_idx" ON "Conversation"("tenantId", "escalatedAt");
