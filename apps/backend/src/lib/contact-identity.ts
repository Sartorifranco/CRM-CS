import type { ChannelType, Contact, Prisma } from '@prisma/client';
import { autoLinkNewContact } from './contact-history';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;

/** Solo dígitos, sin `+`. Vacío → null. */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (!digits) {
    return null;
  }
  return digits;
}

/** Trim + lowercase; null si el formato no es válido. */
export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 320 || !EMAIL_PATTERN.test(email)) {
    return null;
  }
  return email;
}

/**
 * Extrae el identificador usable para phone/email a partir del externalId del canal.
 * WhatsApp guarda dígitos (a veces con sufijo @c.us / @s.whatsapp.net).
 * Telegram solo si el externalId parece un teléfono (no un chat id corto/negativo).
 */
export function identityFromChannel(
  channelType: ChannelType,
  externalId: string,
): { phone?: string; email?: string } {
  if (channelType === 'email') {
    const email = normalizeEmail(externalId);
    return email ? { email } : {};
  }

  if (channelType === 'whatsapp') {
    // Un id privado de WhatsApp (`@lid`) son dígitos, pero no es un teléfono.
    if (externalId.endsWith('@lid')) {
      return {};
    }
    const phone = normalizePhone(externalId.split('@')[0] || externalId);
    if (phone && phone.length >= PHONE_MIN_DIGITS && phone.length <= PHONE_MAX_DIGITS) {
      return { phone };
    }
    return {};
  }

  if (channelType === 'telegram') {
    const raw = externalId.trim();
    if (raw.startsWith('-')) {
      return {};
    }
    const phone = normalizePhone(raw);
    if (phone && phone.length >= PHONE_MIN_DIGITS && phone.length <= PHONE_MAX_DIGITS) {
      return { phone };
    }
  }

  return {};
}

type Tx = Prisma.TransactionClient;

export interface ResolveChannelContactParams {
  tenantId: string;
  channelId: string;
  channelType: ChannelType;
  externalId: string;
  /** Nombre propuesto al crear/vincular. */
  name: string;
  /**
   * Si true y hay nombre en el body saliente, al actualizar un contacto de canal
   * ya existente se pisa el nombre (comportamiento del upsert saliente actual).
   */
  overwriteName?: boolean;
}

/**
 * Busca el contacto del canal; si no hay, intenta vincular un manual del mismo
 * tenant con el mismo phone/email; si no, crea uno nuevo con phone/email del canal.
 */
export async function resolveChannelContact(
  tx: Tx,
  params: ResolveChannelContactParams,
): Promise<Contact> {
  const existing = await tx.contact.findUnique({
    where: {
      channelId_externalId: {
        channelId: params.channelId,
        externalId: params.externalId,
      },
    },
  });
  if (existing) {
    const hasRealName = Boolean(params.name.trim()) && params.name !== params.externalId;
    // Un contacto que quedó con el número como nombre toma el del canal apenas se conoce.
    if (hasRealName && (params.overwriteName || existing.name === existing.externalId)) {
      return tx.contact.update({
        where: { id: existing.id },
        data: { name: params.name.trim() },
      });
    }
    return existing;
  }

  const identity = identityFromChannel(params.channelType, params.externalId);
  let manual: Contact | null = null;
  if (identity.phone || identity.email) {
    const manuals = await tx.contact.findMany({
      where: {
        tenantId: params.tenantId,
        channelId: null,
        ...(identity.phone ? { phone: identity.phone } : { email: identity.email }),
      },
      take: 2,
    });
    if (manuals.length === 1) {
      manual = manuals[0]!;
    }
  }

  if (manual) {
    // El nombre que cargó una persona vale más que el del perfil del canal.
    const keepManualName = !params.overwriteName && Boolean(manual.name.trim());
    return tx.contact.update({
      where: { id: manual.id },
      data: {
        channelId: params.channelId,
        externalId: params.externalId,
        name: keepManualName ? manual.name : params.name.trim() || manual.name,
        phone: manual.phone ?? identity.phone ?? null,
        email: manual.email ?? identity.email ?? null,
      },
    });
  }

  const created = await tx.contact.create({
    data: {
      tenantId: params.tenantId,
      channelId: params.channelId,
      externalId: params.externalId,
      name: params.name.trim() || params.externalId,
      phone: identity.phone ?? null,
      email: identity.email ?? null,
    },
  });
  // La misma persona escribiendo a otro número o canal: queda agrupada con la que ya conocemos.
  const primaryContactId = await autoLinkNewContact(tx, created);
  return primaryContactId ? { ...created, primaryContactId } : created;
}
