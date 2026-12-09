import { createTransport } from 'nodemailer';

const DEFAULT_PUBLIC_APP_URL = 'http://localhost:5173';

export interface SystemMail {
  to: string;
  subject: string;
  text: string;
  /** Se loguea completo si el SMTP de la plataforma no está configurado. */
  link: string;
}

interface SystemSmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
}

function readEnv(name: string): string {
  return process.env[name]?.trim() ?? '';
}

/**
 * SMTP de la plataforma (reset de contraseña, invitaciones).
 * Vacío si falta alguna variable: no es el email configurado por cada tenant.
 */
function readSystemSmtp(): SystemSmtpConfig | null {
  const host = readEnv('SYSTEM_SMTP_HOST');
  const portRaw = readEnv('SYSTEM_SMTP_PORT');
  const user = readEnv('SYSTEM_SMTP_USER');
  const pass = process.env.SYSTEM_SMTP_PASS ?? '';
  const from = readEnv('SYSTEM_SMTP_FROM');

  if (!host || !portRaw || !user || pass.trim() === '' || !from) {
    return null;
  }

  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }

  return { host, port, user, pass, from };
}

export function publicAppUrl(): string {
  const configured = readEnv('PUBLIC_APP_URL');
  return (configured || DEFAULT_PUBLIC_APP_URL).replace(/\/+$/, '');
}

/** True si SYSTEM_SMTP_* está completo y usable. */
export function isSystemMailConfigured(): boolean {
  return readSystemSmtp() !== null;
}

/**
 * Envía un mail transaccional de la plataforma.
 * Si SYSTEM_SMTP_* no está configurado, deja el link en consola y no envía.
 */
export async function sendSystemMail(mail: SystemMail): Promise<void> {
  const smtp = readSystemSmtp();
  if (!smtp) {
    // Sin SMTP configurado, logueamos el mail completo: el link solo no alcanza
    // cuando el cuerpo lleva datos que no están en él (ej. la password temporal
    // de una invitación a un agente nuevo).
    console.info(`Mail de plataforma no configurado. Destinatario: ${mail.to}\n${mail.text}`);
    return;
  }

  const transport = createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 20_000,
  });

  try {
    await transport.sendMail({
      from: smtp.from,
      to: mail.to,
      subject: mail.subject,
      text: mail.text,
    });
  } finally {
    transport.close();
  }
}
