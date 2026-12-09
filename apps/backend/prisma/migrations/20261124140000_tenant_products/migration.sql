-- CreateEnum
CREATE TYPE "Product" AS ENUM ('crm', 'ecommerce', 'tickets');

-- CreateEnum
CREATE TYPE "ProductStatus" AS ENUM ('trialing', 'active', 'past_due', 'canceled');

-- CreateTable
CREATE TABLE "TenantProduct" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "product" "Product" NOT NULL,
    "status" "ProductStatus" NOT NULL,
    "trialEndsAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TenantProduct_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TenantProduct_tenantId_idx" ON "TenantProduct"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "TenantProduct_tenantId_product_key" ON "TenantProduct"("tenantId", "product");

-- AddForeignKey
ALTER TABLE "TenantProduct" ADD CONSTRAINT "TenantProduct_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Tenants existentes quedan con CRM activo para no perder acceso.
INSERT INTO "TenantProduct" ("id", "tenantId", "product", "status", "trialEndsAt", "createdAt", "updatedAt")
SELECT gen_random_uuid(), "id", 'crm'::"Product", 'active'::"ProductStatus", NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Tenant";
