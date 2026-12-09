-- CreateEnum
CREATE TYPE "AgentRole" AS ENUM ('customer_service', 'post_sale', 'sales_prospecting', 'custom');

-- CreateTable
CREATE TABLE "AgentProfile" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "role" "AgentRole" NOT NULL DEFAULT 'customer_service',
    "systemPrompt" TEXT NOT NULL,
    "knowledgeBase" JSONB NOT NULL DEFAULT '{}',
    "escalationRules" JSONB NOT NULL DEFAULT '{}',
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentProfile_tenantId_idx" ON "AgentProfile"("tenantId");

-- AddForeignKey
ALTER TABLE "AgentProfile" ADD CONSTRAINT "AgentProfile_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cada AIConfig pasa a ser el perfil predeterminado del tenant, antes de borrar la tabla vieja.
INSERT INTO "AgentProfile" (
    "id",
    "tenantId",
    "name",
    "role",
    "systemPrompt",
    "knowledgeBase",
    "escalationRules",
    "isDefault",
    "createdAt"
)
SELECT
    "id",
    "tenantId",
    'Atención al cliente',
    'customer_service'::"AgentRole",
    "systemPrompt",
    "knowledgeBase",
    "escalationRules",
    true,
    CURRENT_TIMESTAMP
FROM "AIConfig";

-- Tenants de prueba que nunca tuvieron AIConfig también necesitan un perfil default.
INSERT INTO "AgentProfile" (
    "id",
    "tenantId",
    "name",
    "role",
    "systemPrompt",
    "knowledgeBase",
    "escalationRules",
    "isDefault",
    "createdAt"
)
SELECT
    gen_random_uuid(),
    "id",
    'Atención al cliente',
    'customer_service'::"AgentRole",
    '',
    '{}'::jsonb,
    '{}'::jsonb,
    true,
    CURRENT_TIMESTAMP
FROM "Tenant"
WHERE NOT EXISTS (
    SELECT 1 FROM "AgentProfile" WHERE "AgentProfile"."tenantId" = "Tenant"."id"
);

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "agentProfileId" UUID;

-- Las conversaciones que ya existían siguen usando el perfil que reemplazó a su AIConfig.
UPDATE "Conversation" AS c
SET "agentProfileId" = p."id"
FROM "AgentProfile" AS p
WHERE c."tenantId" = p."tenantId"
  AND p."isDefault" = true
  AND c."agentProfileId" IS NULL;

-- CreateIndex
CREATE INDEX "Conversation_agentProfileId_idx" ON "Conversation"("agentProfileId");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_agentProfileId_fkey" FOREIGN KEY ("agentProfileId") REFERENCES "AgentProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- DropForeignKey
ALTER TABLE "AIConfig" DROP CONSTRAINT "AIConfig_tenantId_fkey";

-- DropTable
DROP TABLE "AIConfig";
