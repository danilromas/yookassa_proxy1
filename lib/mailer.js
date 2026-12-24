import nodemailer from "nodemailer";
import fetch from "node-fetch";

const {
  SMTP_HOST,
  SMTP_PORT = "465",
  SMTP_USER,
  SMTP_PASS,
  SMTP_FROM,
  SUBSCRIBE_CONFIRM_URL,
  SUBSCRIBE_CONFIRM_SECRET,
} = process.env;

function createMailer() {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) return null;
  const port = Number(SMTP_PORT) || 465;
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
}

export const mailer = createMailer();
export const MAIL_FROM = SMTP_FROM || SMTP_USER || "";

export function isMailConfigured() {
  return Boolean(mailer || (SUBSCRIBE_CONFIRM_URL && SUBSCRIBE_CONFIRM_SECRET));
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Отправка письма.
 * 1) SMTP (SMTP_HOST/SMTP_USER/SMTP_PASS) — например smtp.mail.ru:465 с паролем приложения.
 * 2) Если SMTP нет — PHP-скрипт на хостинге (email_subscribe_notify.php, type=custom).
 * Возвращает true/false, не бросает исключений.
 */
export async function sendEmail({ to, subject, text, html, replyTo }) {
  if (!to) return false;
  try {
    if (mailer) {
      await mailer.sendMail({ from: MAIL_FROM, to, subject, text, html, replyTo });
      return true;
    }
    if (SUBSCRIBE_CONFIRM_URL && SUBSCRIBE_CONFIRM_SECRET) {
      const params = new URLSearchParams({
        secret: SUBSCRIBE_CONFIRM_SECRET,
        type: "custom",
        email: to,
        subject,
        text: text ?? "",
        html: html ?? "",
      });
      const response = await fetch(SUBSCRIBE_CONFIRM_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      if (!response.ok) {
        console.error("PHP mail relay error", response.status, await response.text().catch(() => ""));
        return false;
      }
      return true;
    }
    console.warn("Email not sent: neither SMTP nor PHP relay configured");
    return false;
  } catch (err) {
    console.error("sendEmail error:", err);
    return false;
  }
}

/** Обёртка письма в простой брендированный шаблон. */
export function emailLayout(title, bodyHtml) {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f6f2ec">
  <div style="max-width:600px;margin:0 auto;padding:24px;font-family:Georgia,'Times New Roman',serif;color:#2b2420">
    <div style="text-align:center;padding:12px 0 20px;font-size:22px;font-weight:bold;color:#7a2e2e">АNТИК.Детство®</div>
    <div style="background:#fff;border-radius:16px;padding:24px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:15px;line-height:1.55">
      <h2 style="margin:0 0 16px;font-family:Georgia,serif;font-size:20px">${escapeHtml(title)}</h2>
      ${bodyHtml}
    </div>
    <p style="text-align:center;font-family:Arial,sans-serif;font-size:12px;color:#8a7f76;margin-top:16px">
      Фабрика ёлочных игрушек «АNТИК.Детство» · antikdetstvo.ru
    </p>
  </div>
</body></html>`;
}
