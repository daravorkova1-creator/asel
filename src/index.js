
const SITE_ORIGIN = "https://asel.daravorkova1.workers.dev";

const cors = {
  "Access-Control-Allow-Origin": SITE_ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function isAdmin(request, env) {
  return Boolean(env.ADMIN_TOKEN) &&
    request.headers.get("Authorization") === `Bearer ${env.ADMIN_TOKEN}`;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) &&
    d.toISOString().slice(0, 10) === value;
}

function validTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value || "");
}

function todayMoscow() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

async function notifyAdmin(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_ADMIN_CHAT_ID) {
    throw new Error("Telegram configuration missing");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_ADMIN_CHAT_ID,
        text
      })
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || "Telegram error");
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
            if (path === "/api/telegram-webhook" && method === "POST") {
        const update = await request.json();

        const message = update.message;
        if (!message?.text || !message.chat?.id) {
          return json({ success: true });
        }

        const chatId = String(message.chat.id);
        const text = message.text.trim();

        if (chatId !== String(env.TELEGRAM_ADMIN_CHAT_ID)) {
          return json({ success: true });
        }

        let reply = "Неизвестная команда. Используй /start.";

        if (text === "/start") {
          reply = [
            "Добро пожаловать в админ-панель Асель!",
            "",
            "Доступные команды:",
            "/start — главное меню",
            "/help — список команд"
          ].join("\n");
        }

        if (text === "/help") {
          reply = [
            "Команды админ-панели:",
            "/start — главное меню",
            "/help — помощь"
          ].join("\n");
        }

        await fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: chatId,
              text: reply
            })
          }
        );

        return json({ success: true });
      }
      if (path === "/api/health" && method === "GET") {
        const db = await env.DB.prepare("SELECT 1 AS connected").first();
        return json({
          success: db?.connected === 1,
          database: db?.connected === 1 ? "connected" : "error"
        });
      }

      if (path === "/api/slots" && method === "GET") {
        const date = url.searchParams.get("date");

        if (date && !validDate(date)) {
          return json({ success: false, error: "Invalid date" }, 400);
        }

        let sql = `
          SELECT s.id, s.slot_date, s.slot_time
          FROM slots s
          WHERE s.is_active = 1
            AND s.slot_date >= ?
            AND NOT EXISTS (
              SELECT 1 FROM bookings b
              WHERE b.slot_id = s.id
                AND b.status IN ('pending', 'confirmed')
            )
        `;

        const params = [todayMoscow()];

        if (date) {
          sql += " AND s.slot_date = ?";
          params.push(date);
        }

        sql += " ORDER BY s.slot_date, s.slot_time";

        const result = await env.DB.prepare(sql).bind(...params).all();

        return json({ success: true, slots: result.results });
      }

      if (path === "/api/slots" && method === "POST") {
        if (!isAdmin(request, env)) {
          return json({ success: false, error: "Unauthorized" }, 401);
        }

        const body = await request.json();
        const { slot_date, slot_time } = body;

        if (!validDate(slot_date) || !validTime(slot_time) ||
            slot_date < todayMoscow()) {
          return json({ success: false, error: "Invalid date or time" }, 400);
        }

        await env.DB.prepare(`
          INSERT INTO slots (slot_date, slot_time, is_active)
          VALUES (?, ?, 1)
          ON CONFLICT(slot_date, slot_time)
          DO UPDATE SET is_active = 1
        `).bind(slot_date, slot_time).run();

        return json({ success: true, message: "Slot added" }, 201);
      }

      if (path === "/api/bookings" && method === "POST") {
        const body = await request.json();

        const {
          name, contact_type, contact_value,
          slot_id, service_category, service_name,
          service_price, lash_color, lash_curl
        } = body;

        if (
          typeof name !== "string" || !name.trim() ||
          !["telegram", "whatsapp"].includes(contact_type) ||
          typeof contact_value !== "string" || !contact_value.trim() ||
          !Number.isInteger(Number(slot_id)) ||
          typeof service_name !== "string" || !service_name.trim()
        ) {
          return json({ success: false, error: "Invalid booking data" }, 400);
        }

        const slot = await env.DB.prepare(`
          SELECT id, slot_date, slot_time
          FROM slots
          WHERE id = ? AND is_active = 1 AND slot_date >= ?
        `).bind(Number(slot_id), todayMoscow()).first();

        if (!slot) {
          return json({ success: false, error: "Slot unavailable" }, 409);
        }

        const customer = await env.DB.prepare(`
          INSERT INTO customers (name, contact_type, contact_value)
          VALUES (?, ?, ?)
          ON CONFLICT(contact_type, contact_value)
          DO UPDATE SET name = excluded.name, updated_at = CURRENT_TIMESTAMP
          RETURNING id
        `).bind(
          name.trim(),
          contact_type,
          contact_value.trim()
        ).first();

        let booking;

        try {
          booking = await env.DB.prepare(`
            INSERT INTO bookings (
              customer_id, slot_id, service_category, service_name,
              service_price, lash_color, lash_curl, status
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
            RETURNING id
          `).bind(
            customer.id,
            Number(slot_id),
            service_category || "",
            service_name.trim(),
            String(service_price ?? ""),
            lash_color || "",
            lash_curl || ""
          ).first();
        } catch (error) {
          return json({
            success: false,
            error: "Slot already booked"
          }, 409);
        }

        const message = [
          "🆕 НОВАЯ ЗАЯВКА",
          "",
          `Заявка №${booking.id}`,
          `Клиент: ${name.trim()}`,
          `Контакт: ${contact_type} — ${contact_value.trim()}`,
          `Услуга: ${service_name}`,
          `Цена: ${service_price ?? "не указана"}`,
          `Дата: ${slot.slot_date}`,
          `Время: ${slot.slot_time}`,
          `Цвет ресниц: ${lash_color || "не указан"}`,
          `Изгиб: ${lash_curl || "не указан"}`,
          "",
          "Статус: ожидает подтверждения."
        ].join("\n");

        try {
          await notifyAdmin(env, message);
        } catch (error) {
          console.error("Telegram notification failed:", error);
        }

        return json({
          success: true,
          booking_id: booking.id,
          status: "pending"
        }, 201);
      }

      const deleteMatch = path.match(/^\/api\/slots\/(\d+)$/);

      if (deleteMatch && method === "DELETE") {
        if (!isAdmin(request, env)) {
          return json({ success: false, error: "Unauthorized" }, 401);
        }

        const id = Number(deleteMatch[1]);

        const active = await env.DB.prepare(`
          SELECT id FROM bookings
          WHERE slot_id = ? AND status IN ('pending', 'confirmed')
          LIMIT 1
        `).bind(id).first();

        if (active) {
          return json({ success: false, error: "Slot has active booking" }, 409);
        }

        await env.DB.prepare(
          "UPDATE slots SET is_active = 0 WHERE id = ?"
        ).bind(id).run();

        return json({ success: true });
      }

      return json({ success: false, error: "Endpoint not found" }, 404);

    } catch (error) {
      console.error("API error:", error);
      return json({ success: false, error: "Server error" }, 500);
    }
  }
};
