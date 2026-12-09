-- Datos del negocio por tenant y ajustes del asistente por perfil.
ALTER TABLE "Tenant" ADD COLUMN IF NOT EXISTS "businessInfo" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "AgentProfile" ADD COLUMN IF NOT EXISTS "assistantSettings" JSONB NOT NULL DEFAULT '{}';
