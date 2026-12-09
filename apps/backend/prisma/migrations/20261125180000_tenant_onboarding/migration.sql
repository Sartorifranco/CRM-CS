-- Estado del onboarding de 3 pasos por tenant.
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "onboardingStatus" TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "onboardingStep" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "onboardingCompletedAt" TIMESTAMP(3);

-- Pilotos y demos ya existentes: no mostrar el asistente.
UPDATE "Tenant"
SET "onboardingStatus" = 'completed',
    "onboardingCompletedAt" = now()
WHERE "onboardingStatus" = 'pending';
