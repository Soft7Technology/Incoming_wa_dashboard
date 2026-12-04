import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';

type Ticket = { id: string; name: string; email: string; subject: string; message: string; channel: string };
type Mailer = Pick<nodemailer.Transporter, 'sendMail'>;
const singleAddress = /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/;

/** Support has its own mailbox; OTP and invitation SMTP settings are independent. */
export function createSupportTicketNotifier(
  env: NodeJS.ProcessEnv = process.env,
  createTransport: (options: SMTPTransport.Options) => Mailer = nodemailer.createTransport,
  log: (message: string, details: object) => void = console.error,
) {
  let transporter: Mailer | undefined;
  return async (ticket: Ticket): Promise<void> => {
    if (ticket.channel !== 'ticket' || env.SUPPORT_EMAIL_ENABLED !== 'true') return;
    try {
      const user = env.SUPPORT_SMTP_USER?.trim();
      const recipient = (env.SUPPORT_EMAIL_TO || user)?.trim();
      const port = Number(env.SUPPORT_SMTP_PORT);
      if (!env.SUPPORT_SMTP_HOST || !env.SUPPORT_SMTP_PASS || !user || !recipient ||
          !singleAddress.test(user) || !singleAddress.test(recipient) ||
          !Number.isInteger(port) || port < 1 || port > 65535 ||
          !['true', 'false'].includes(env.SUPPORT_SMTP_SECURE || '')) {
        throw Object.assign(new Error('Support email configuration is incomplete'), { code: 'SUPPORT_SMTP_CONFIG' });
      }
      transporter ||= createTransport({
        host: env.SUPPORT_SMTP_HOST, port, secure: env.SUPPORT_SMTP_SECURE === 'true',
        auth: { user, pass: env.SUPPORT_SMTP_PASS },
        connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000,
        disableFileAccess: true, disableUrlAccess: true,
      });
      await transporter.sendMail({
        from: { name: 'Soft7 Support', address: user }, to: recipient,
        ...(singleAddress.test(ticket.email) ? { replyTo: { name: ticket.name, address: ticket.email } } : {}),
        subject: `[Support ticket ${ticket.id}] ${ticket.subject.replace(/[\r\n]+/g, ' ').slice(0, 255)}`,
        text: `New support ticket\n\nTicket: ${ticket.id}\nName: ${ticket.name}\nEmail: ${ticket.email}\nSubject: ${ticket.subject}\n\n${ticket.message}`,
        disableFileAccess: true, disableUrlAccess: true,
      });
    } catch (error: any) {
      // The ticket is already committed. An email outage must not make clients recreate it.
      // Do not log credentials, ticket contents, or raw SMTP responses.
      log('[Support email] Notification failed', {
        ticketId: ticket.id, code: error?.code || 'SUPPORT_EMAIL_FAILED', responseCode: error?.responseCode,
      });
    }
  };
}

export const notifyNewSupportTicket = createSupportTicketNotifier();
