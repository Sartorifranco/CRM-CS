-- ProductStatus: expired (prueba vencida) y suspended (gracia vencida).
ALTER TYPE "ProductStatus" ADD VALUE IF NOT EXISTS 'expired';
ALTER TYPE "ProductStatus" ADD VALUE IF NOT EXISTS 'suspended';

-- TenantProduct: plan contratado, gracia y exención de cobro.
ALTER TABLE "TenantProduct" ADD COLUMN IF NOT EXISTS "plan" TEXT;
ALTER TABLE "TenantProduct" ADD COLUMN IF NOT EXISTS "graceEndsAt" TIMESTAMP(3);
ALTER TABLE "TenantProduct" ADD COLUMN IF NOT EXISTS "billingExempt" BOOLEAN NOT NULL DEFAULT false;

-- Filas de prueba de Stripe: se recrea la tabla con el modelo de Mercado Pago.
DROP TABLE IF EXISTS "Subscription";
DROP TYPE IF EXISTS "SubscriptionStatus";

CREATE TYPE "SubscriptionStatus" AS ENUM ('pending', 'authorized', 'past_due', 'paused', 'cancelled');

CREATE TABLE "Subscription" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "mpPreapprovalId" TEXT,
    "mpStatus" TEXT,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'pending',
    "amount" INTEGER NOT NULL,
    "extraAgents" INTEGER NOT NULL DEFAULT 0,
    "items" JSONB NOT NULL,
    "payerEmail" TEXT NOT NULL,
    "initPoint" TEXT,
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Subscription_tenantId_key" ON "Subscription"("tenantId");
CREATE UNIQUE INDEX "Subscription_mpPreapprovalId_key" ON "Subscription"("mpPreapprovalId");

ALTER TABLE "Subscription"
  ADD CONSTRAINT "Subscription_tenantId_fkey"
  FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
