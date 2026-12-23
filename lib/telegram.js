import fetch from "node-fetch";

const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;

/** Сообщение в Telegram (по умолчанию — в чат магазина TELEGRAM_CHAT_ID). Не бросает исключений. */
export async function sendTelegram(text, chatId = TELEGRAM_CHAT_ID) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      console.error("Telegram sendMessage error", response.status, data);
      return false;
    }
    return true;
  } catch (error) {
    console.error("Telegram sendMessage exception", error);
    return false;
  }
}
