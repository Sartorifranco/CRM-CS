-- Una misma persona con varios contactos (un WhatsApp, otro número, Mercado Libre): se agrupan
-- apuntando al contacto principal, sin mover conversaciones (cada una responde por su canal).
ALTER TABLE "Contact" ADD COLUMN "primaryContactId" UUID;
CREATE INDEX "Contact_primaryContactId_idx" ON "Contact"("primaryContactId");
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_primaryContactId_fkey" FOREIGN KEY ("primaryContactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Importes en centavos de pesos: un Int se queda corto pasados los $21 millones.
ALTER TABLE "Deal" ALTER COLUMN "value" SET DATA TYPE BIGINT;
ALTER TABLE "Quote" ALTER COLUMN "total" SET DATA TYPE BIGINT;
