-- AlterTable: contactos manuales (sin canal) + ficha
ALTER TABLE "Contact" ALTER COLUMN "channelId" DROP NOT NULL;
ALTER TABLE "Contact" ALTER COLUMN "externalId" DROP NOT NULL;

ALTER TABLE "Contact" ADD COLUMN "phone" TEXT,
ADD COLUMN "email" TEXT,
ADD COLUMN "notes" TEXT,
ADD COLUMN "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill phone/email desde el canal de origen
UPDATE "Contact" AS c
SET "email" = lower(c."externalId")
FROM "Channel" AS ch
WHERE c."channelId" = ch."id"
  AND ch."type" = 'email'
  AND c."externalId" IS NOT NULL
  AND c."externalId" <> '';

UPDATE "Contact" AS c
SET "phone" = regexp_replace(
  split_part(c."externalId", '@', 1),
  '[^0-9]',
  '',
  'g'
)
FROM "Channel" AS ch
WHERE c."channelId" = ch."id"
  AND ch."type" = 'whatsapp'
  AND c."externalId" IS NOT NULL
  AND c."externalId" <> '';

-- Vaciar phones que quedaron vacíos tras limpiar
UPDATE "Contact" SET "phone" = NULL WHERE "phone" = '';

-- CreateIndex
CREATE INDEX "Contact_tenantId_email_idx" ON "Contact"("tenantId", "email");
CREATE INDEX "Contact_tenantId_phone_idx" ON "Contact"("tenantId", "phone");

-- CreateTable: etiquetas ↔ contactos (igual que Conversation ↔ Tag)
CREATE TABLE "_ContactToTag" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_ContactToTag_AB_pkey" PRIMARY KEY ("A","B")
);

CREATE INDEX "_ContactToTag_B_index" ON "_ContactToTag"("B");

ALTER TABLE "_ContactToTag" ADD CONSTRAINT "_ContactToTag_A_fkey" FOREIGN KEY ("A") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "_ContactToTag" ADD CONSTRAINT "_ContactToTag_B_fkey" FOREIGN KEY ("B") REFERENCES "Tag"("id") ON DELETE CASCADE ON UPDATE CASCADE;
