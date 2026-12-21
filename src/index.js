
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/telegram-test") {
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_ADMIN_CHAT_ID) {
        return Response.json({
          success: false,
          error: "Telegram settings missing"
        }, { status: 500 });
      }

      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            chat_id: env.TELEGRAM_ADMIN_CHAT_ID,
            text: "🎉 Тестовое сообщение! Сайт Асель успешно подключается к Telegram."
          })
        }
      );

      const result = await response.json();

      return Response.json({
        success: result.ok,
        telegram: result.ok ? "message_sent" : result.description
      });
    }

    return env.ASSETS.fetch(request);
  }
};
