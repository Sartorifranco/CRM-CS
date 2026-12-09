-- AlterTable: contador que invalida los tokens emitidos antes de cambiar la contraseña
ALTER TABLE "User" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SuperAdmin" ADD COLUMN "tokenVersion" INTEGER NOT NULL DEFAULT 0;
