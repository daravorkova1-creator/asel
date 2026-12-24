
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
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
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
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = Object.fromEntries(
    parts.map(part => [part.type, part.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

const MAIN_KEYBOARD = {
  keyboard: [
    [{ text: "＋ Добавить окошко" }],
    [{ text: "📅 Посмотреть расписание" }]
  ],
  resize_keyboard: true,
  is_persistent: true
};

async function telegram(env, method, data) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("TELEGRAM_BOT_TOKEN is missing");
  }

  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!result.ok) {
    throw new Error(result.description || "Telegram API error");
  }

  return result;
}

async function sendAdmin(env, chatId, text, keyboard = MAIN_KEYBOARD) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: keyboard
  });
}

// =====================================================
// TWO ADMINISTRATORS
// =====================================================

function getAdminChatIds(env) {
  const raw =
    env.TELEGRAM_ADMIN_CHAT_IDS ||
    env.TELEGRAM_ADMIN_CHAT_ID ||
    "";

  return [...new Set(
    raw.split(",").map(id => id.trim()).filter(Boolean)
  )];
}

function isAdminChat(chatId, env) {
  return getAdminChatIds(env).includes(String(chatId));
}

async function notifyAdmin(env, text, bookingId) {
  const adminIds = getAdminChatIds(env);

  if (!adminIds.length) {
    throw new Error("TELEGRAM_ADMIN_CHAT_IDS is missing");
  }

  const replyMarkup = {
    inline_keyboard: [[
      {
        text: "✅ Подтвердить",
        callback_data: `booking_confirm:${bookingId}`
      },
      {
        text: "✖️ Отклонить",
        callback_data: `booking_reject:${bookingId}`
      }
    ]]
  };

  const results = await Promise.allSettled(
    adminIds.map(chatId =>
      telegram(env, "sendMessage", {
        chat_id: chatId,
        text,
        reply_markup: replyMarkup
      })
    )
  );

  const delivered = results.filter(
    result => result.status === "fulfilled"
  ).length;

  if (!delivered) {
    throw results.find(
      result => result.status === "rejected"
    )?.reason || new Error("Telegram notification failed");
  }

  if (delivered !== adminIds.length) {
    console.error("Some admin notifications failed", results);
  }

  return {
    delivered,
    total: adminIds.length
  };
}

// =====================================================
// ADMIN STATE
// =====================================================

async function getAdminState(env, chatId) {
  return env.DB.prepare(`
    SELECT action, step, data
    FROM telegram_admin_state
    WHERE chat_id = ?
  `).bind(String(chatId)).first();
}

async function setAdminState(
  env,
  chatId,
  action,
  step,
  data = {}
) {
  await env.DB.prepare(`
    INSERT INTO telegram_admin_state
      (chat_id, action, step, data, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(chat_id) DO UPDATE SET
      action = excluded.action,
      step = excluded.step,
      data = excluded.data,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    String(chatId),
    action,
    step,
    JSON.stringify(data)
  ).run();
}

async function clearAdminState(env, chatId) {
  await env.DB.prepare(`
    DELETE FROM telegram_admin_state
    WHERE chat_id = ?
  `).bind(String(chatId)).run();
}

// =====================================================
// SCHEDULE
// =====================================================

async function showSchedule(env, chatId) {
  const result = await env.DB.prepare(`
    SELECT s.slot_date, s.slot_time
    FROM slots s
    WHERE s.is_active = 1
      AND date(s.slot_date) >= date(?)
      AND NOT EXISTS (
        SELECT 1
        FROM bookings b
        WHERE b.slot_id = s.id
          AND b.status IN ('pending', 'confirmed')
      )
    ORDER BY s.slot_date, s.slot_time
    LIMIT 100
  `).bind(todayMoscow()).all();

  const slots = result.results || [];

  if (!slots.length) {
    await sendAdmin(
      env,
      chatId,
      "Пока нет свободных окошек.\n\nНажми «＋ Добавить окошко», чтобы создать новое."
    );
    return;
  }

  const grouped = {};

  for (const slot of slots) {
    if (!grouped[slot.slot_date]) {
      grouped[slot.slot_date] = [];
    }

    grouped[slot.slot_date].push(slot.slot_time);
  }

  const lines = ["📅 СВОБОДНЫЕ ОКОШКИ", ""];

  for (const [date, times] of Object.entries(grouped)) {
    lines.push(`📌 ${date}`);
    lines.push(times.map(time => `• ${time}`).join("\n"));
    lines.push("");
  }

  await sendAdmin(env, chatId, lines.join("\n"));
}

// =====================================================
// TELEGRAM ADMIN MESSAGES
// =====================================================

async function handleTelegramMessage(env, message) {
  const chatId = String(message.chat.id);
  const text = (message.text || "").trim();

  if (!isAdminChat(chatId, env)) {
    return;
  }

  if (text === "/start" || text === "/help") {
    await clearAdminState(env, chatId);

    await sendAdmin(
      env,
      chatId,
      [
        "Добро пожаловать в админ-панель Асель! ✨",
        "",
        "Здесь можно управлять расписанием.",
        "",
        "Выбери действие:"
      ].join("\n")
    );

    return;
  }

  if (text === "/cancel" || text === "Отмена") {
    await clearAdminState(env, chatId);

    await sendAdmin(
      env,
      chatId,
      "Действие отменено. Возвращаемся в меню."
    );

    return;
  }

  if (text === "＋ Добавить окошко") {
    await setAdminState(
      env,
      chatId,
      "add_slot",
      "date"
    );

    await sendAdmin(
      env,
      chatId,
      [
        "＋ ДОБАВЛЕНИЕ ОКОШКА",
        "",
        "Введи дату в формате:",
        "ГГГГ-ММ-ДД",
        "",
        "Например: 2027-01-15",
        "",
        "Для отмены отправь /cancel"
      ].join("\n")
    );

    return;
  }

  if (text === "📅 Посмотреть расписание") {
    await clearAdminState(env, chatId);
    await showSchedule(env, chatId);
    return;
  }

  const state = await getAdminState(env, chatId);

  // STEP 1: DATE

  if (state?.action === "add_slot" && state.step === "date") {
    if (!validDate(text) || text < todayMoscow()) {
      await sendAdmin(
        env,
        chatId,
        "Некорректная дата или дата уже прошла.\nВведи дату в формате ГГГГ-ММ-ДД."
      );

      return;
    }

    await setAdminState(
      env,
      chatId,
      "add_slot",
      "times",
      {
        slot_date: text,
        times: []
      }
    );

    await sendAdmin(
      env,
      chatId,
      [
        `📅 Дата: ${text}`,
        "",
        "Введи первое время в формате ЧЧ:ММ, например 10:00.",
        "После каждого времени можно добавить следующее.",
        "Когда закончишь, нажми «✅ Готово».",
        "Для отмены отправь /cancel"
      ].join("\n"),
      {
        keyboard: [
          [{ text: "✅ Готово" }],
          [{ text: "Отмена" }]
        ],
        resize_keyboard: true
      }
    );

    return;
  }

  // STEP 2: MULTIPLE TIMES

  if (state?.action === "add_slot" && state.step === "times") {
    let data;

    try {
      data = JSON.parse(state.data || "{}");
    } catch {
      await clearAdminState(env, chatId);

      await sendAdmin(
        env,
        chatId,
        "Не удалось прочитать данные. Начни заново."
      );

      return;
    }

    const slotDate = data.slot_date;
    const times = Array.isArray(data.times) ? data.times : [];

    if (!validDate(slotDate) || slotDate < todayMoscow()) {
      await clearAdminState(env, chatId);

      await sendAdmin(
        env,
        chatId,
        "Дата устарела. Начни добавление заново."
      );

      return;
    }

    if (text === "＋ Ещё время") {
      await sendAdmin(
        env,
        chatId,
        "Введи следующее время в формате ЧЧ:ММ, например 14:30.",
        {
          keyboard: [
            [{ text: "✅ Готово" }],
            [{ text: "Отмена" }]
          ],
          resize_keyboard: true
        }
      );

      return;
    }

    if (text === "✅ Готово" || text.toLowerCase() === "готово") {
      if (!times.length) {
        await sendAdmin(
          env,
          chatId,
          "Ты ещё не добавила ни одного времени. Введи время, например 10:00."
        );

        return;
      }

      try {
        const added = [];
        const skipped = [];

        for (const time of times) {
          const existing = await env.DB.prepare(`
            SELECT id, is_active
            FROM slots
            WHERE slot_date = ? AND slot_time = ?
            LIMIT 1
          `).bind(slotDate, time).first();

          if (existing?.is_active === 1) {
            skipped.push(time);
          } else if (existing) {
            await env.DB.prepare(`
              UPDATE slots
              SET is_active = 1
              WHERE id = ?
            `).bind(existing.id).run();

            added.push(time);
          } else {
            await env.DB.prepare(`
              INSERT INTO slots (slot_date, slot_time, is_active)
              VALUES (?, ?, 1)
            `).bind(slotDate, time).run();

            added.push(time);
          }
        }

        await clearAdminState(env, chatId);

        const lines = [
          "✅ СОХРАНЕНИЕ ЗАВЕРШЕНО",
          "",
          `📅 Дата: ${slotDate}`,
          ""
        ];

        if (added.length) {
          lines.push(`Добавлены: ${added.join(", ")}`);
        }

        if (skipped.length) {
          lines.push(`Уже существовали: ${skipped.join(", ")}`);
        }

        lines.push("", "Расписание обновлено.");

        await sendAdmin(env, chatId, lines.join("\n"));

      } catch (error) {
        console.error("Bulk slot creation error:", error);

        await sendAdmin(
          env,
          chatId,
          "Не удалось сохранить окошки. Попробуй ещё раз или отправь /cancel."
        );
      }

      return;
    }

    if (!validTime(text)) {
      await sendAdmin(
        env,
        chatId,
        "Некорректное время. Введи ЧЧ:ММ, например 14:30.",
        {
          keyboard: [
            [{ text: "✅ Готово" }],
            [{ text: "Отмена" }]
          ],
          resize_keyboard: true
        }
      );

      return;
    }

    if (times.includes(text)) {
      await sendAdmin(
        env,
        chatId,
        `Время ${text} уже добавлено. Введи другое или нажми «✅ Готово».`,
        {
          keyboard: [
            [
              { text: "＋ Ещё время" },
              { text: "✅ Готово" }
            ],
            [{ text: "Отмена" }]
          ],
          resize_keyboard: true
        }
      );

      return;
    }

    times.push(text);

    await setAdminState(
      env,
      chatId,
      "add_slot",
      "times",
      {
        slot_date: slotDate,
        times
      }
    );

    await sendAdmin(
      env,
      chatId,
      `Добавлено время: ${text}\n\nВыбрано: ${times.join(", ")}\n\nВведи ещё одно время или нажми «✅ Готово».`,
      {
        keyboard: [
          [
            { text: "＋ Ещё время" },
            { text: "✅ Готово" }
          ],
          [{ text: "Отмена" }]
        ],
        resize_keyboard: true
      }
    );

    return;
  }

  await sendAdmin(
    env,
    chatId,
    "Не поняла команду. Выбери действие кнопкой или отправь /start."
  );
}

// =====================================================
// BOOKING CONFIRM / REJECT
// =====================================================

async function handleBookingCallback(env, callback) {
  const chatId = String(
    callback.message?.chat?.id || callback.from?.id || ""
  );

  const callbackId = callback.id;

  if (!isAdminChat(chatId, env)) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Нет доступа.",
      show_alert: true
    });

    return;
  }

  const match = /^(booking_confirm|booking_reject):(\d+)$/.exec(
    callback.data || ""
  );

  if (!match) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Неизвестное действие."
    });

    return;
  }

  const bookingId = Number(match[2]);

  const nextStatus =
    match[1] === "booking_confirm"
      ? "confirmed"
      : "rejected";

  const booking = await env.DB.prepare(`
    SELECT
      b.id,
      b.status,
      c.name,
      c.contact_type,
      c.contact_value,
      b.service_name,
      b.service_price,
      s.slot_date,
      s.slot_time
    FROM bookings b
    JOIN customers c ON c.id = b.customer_id
    JOIN slots s ON s.id = b.slot_id
    WHERE b.id = ?
  `).bind(bookingId).first();

  if (!booking) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Заявка не найдена.",
      show_alert: true
    });

    return;
  }

  if (booking.status !== "pending") {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Эта заявка уже обработана.",
      show_alert: true
    });

    return;
  }

  const update = await env.DB.prepare(`
    UPDATE bookings
    SET status = ?
    WHERE id = ? AND status = 'pending'
  `).bind(nextStatus, bookingId).run();

  if (!update.meta?.changes) {
    await telegram(env, "answerCallbackQuery", {
      callback_query_id: callbackId,
      text: "Заявка уже обработана.",
      show_alert: true
    });

    return;
  }

  const statusText =
    nextStatus === "confirmed"
      ? "✅ ЗАПИСЬ ПОДТВЕРЖДЕНА"
      : "✖️ ЗАЯВКА ОТКЛОНЕНА";

  const details = [
    statusText,
    `Заявка №${booking.id}`,
    `Клиент: ${booking.name}`,
    `Услуга: ${booking.service_name}`,
    `Дата: ${booking.slot_date}`,
    `Время: ${booking.slot_time}`,
    `Контакт: ${booking.contact_type} — ${booking.contact_value}`,
    nextStatus === "rejected"
      ? "Окошко снова доступно для записи."
      : "Время закреплено за клиентом."
  ].join("\n");

  await telegram(env, "answerCallbackQuery", {
    callback_query_id: callbackId,
    text: nextStatus === "confirmed"
      ? "Запись подтверждена"
      : "Заявка отклонена"
  });

  if (callback.message?.chat?.id && callback.message?.message_id) {
    await telegram(env, "editMessageText", {
      chat_id: callback.message.chat.id,
      message_id: callback.message.message_id,
      text: details,
      reply_markup: {
        inline_keyboard: []
      }
    });
  } else {
    await sendAdmin(env, chatId, details);
  }
}

// =====================================================
// MAIN WORKER
// =====================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: cors
      });
    }

    try {
      // TELEGRAM WEBHOOK

      if (path === "/api/telegram-webhook" && method === "POST") {
        const update = await request.json();

        try {
          if (update.callback_query) {
            await handleBookingCallback(env, update.callback_query);
          } else if (update.message?.chat?.id) {
            await handleTelegramMessage(env, update.message);
          }
        } catch (error) {
          console.error("Telegram webhook error:", error);
        }

        return json({ success: true });
      }

      // HEALTH CHECK

      if (path === "/api/health" && method === "GET") {
        const db = await env.DB.prepare(
          "SELECT 1 AS connected"
        ).first();

        return json({
          success: db?.connected === 1,
          database: db?.connected === 1 ? "connected" : "error"
        });
      }

      // GET SLOTS

      if (path === "/api/slots" && method === "GET") {
        const date = url.searchParams.get("date");

        if (date && !validDate(date)) {
          return json({
            success: false,
            error: "Invalid date"
          }, 400);
        }

        let sql = `
          SELECT s.id, s.slot_date, s.slot_time
          FROM slots s
          WHERE s.is_active = 1
            AND date(s.slot_date) >= date(?)
            AND NOT EXISTS (
              SELECT 1
              FROM bookings b
              WHERE b.slot_id = s.id
                AND b.status IN ('pending', 'confirmed')
            )
        `;

        const params = [todayMoscow()];

        if (date) {
          sql += " AND date(s.slot_date) = date(?)";
          params.push(date);
        }

        sql += " ORDER BY s.slot_date, s.slot_time";

        const result = await env.DB.prepare(sql)
          .bind(...params)
          .all();

        return json({
          success: true,
          slots: result.results || []
        });
      }

      // ADD SINGLE SLOT THROUGH API

      if (path === "/api/slots" && method === "POST") {
        if (!isAdmin(request, env)) {
          return json({
            success: false,
            error: "Unauthorized"
          }, 401);
        }

        const body = await request.json();
        const { slot_date, slot_time } = body;

        if (
          !validDate(slot_date) ||
          !validTime(slot_time) ||
          slot_date < todayMoscow()
        ) {
          return json({
            success: false,
            error: "Invalid date or time"
          }, 400);
        }

        const existing = await env.DB.prepare(`
          SELECT id
          FROM slots
          WHERE slot_date = ? AND slot_time = ?
          LIMIT 1
        `).bind(slot_date, slot_time).first();

        if (existing) {
          await env.DB.prepare(`
            UPDATE slots
            SET is_active = 1
            WHERE id = ?
          `).bind(existing.id).run();
        } else {
          await env.DB.prepare(`
            INSERT INTO slots (slot_date, slot_time, is_active)
            VALUES (?, ?, 1)
          `).bind(slot_date, slot_time).run();
        }

        return json({
          success: true,
          message: "Slot added"
        }, 201);
      }

      // CREATE BOOKING

      if (path === "/api/bookings" && method === "POST") {
        const body = await request.json();

        const {
          name,
          contact_type,
          contact_value,
          slot_id,
          service_category,
          service_name,
          service_price,
          lash_color,
          lash_curl
        } = body;

        if (
          typeof name !== "string" ||
          !name.trim() ||
          !["telegram", "whatsapp"].includes(contact_type) ||
          typeof contact_value !== "string" ||
          !contact_value.trim() ||
          !Number.isInteger(Number(slot_id)) ||
          typeof service_name !== "string" ||
          !service_name.trim()
        ) {
          return json({
            success: false,
            error: "Invalid booking data"
          }, 400);
        }

        const slot = await env.DB.prepare(`
          SELECT id, slot_date, slot_time
          FROM slots
          WHERE id = ?
            AND is_active = 1
            AND date(slot_date) >= date(?)
        `).bind(
          Number(slot_id),
          todayMoscow()
        ).first();

        if (!slot) {
          return json({
            success: false,
            error: "Slot unavailable"
          }, 409);
        }

        let customer = await env.DB.prepare(`
          SELECT id
          FROM customers
          WHERE contact_type = ? AND contact_value = ?
          LIMIT 1
        `).bind(
          contact_type,
          contact_value.trim()
        ).first();

        if (customer) {
          await env.DB.prepare(`
            UPDATE customers
            SET name = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
          `).bind(
            name.trim(),
            customer.id
          ).run();
        } else {
          const insertedCustomer = await env.DB.prepare(`
            INSERT INTO customers (name, contact_type, contact_value)
            VALUES (?, ?, ?)
            RETURNING id
          `).bind(
            name.trim(),
            contact_type,
            contact_value.trim()
          ).first();

          customer = insertedCustomer;
        }

        let booking;

        try {
          booking = await env.DB.prepare(`
            INSERT INTO bookings (
              customer_id,
              slot_id,
              service_category,
              service_name,
              service_price,
              lash_color,
              lash_curl,
              status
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
          const message = String(error?.message || error);

          if (/UNIQUE constraint failed|constraint/i.test(message)) {
            return json({
              success: false,
              error: "Slot already booked"
            }, 409);
          }

          console.error("Booking insert failed:", error);

          return json({
            success: false,
            error: "Could not save booking"
          }, 500);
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

        let notificationSent = false;
        let notificationResult = null;

        try {
          notificationResult = await notifyAdmin(
            env,
            message,
            booking.id
          );

          notificationSent = notificationResult.delivered > 0;
        } catch (error) {
          console.error("Telegram notification failed:", error);
        }

        return json({
          success: true,
          booking_id: booking.id,
          status: "pending",
          notification_sent: notificationSent,
          admins_notified: notificationResult?.delivered || 0
        }, 201);
      }

      // DELETE / DEACTIVATE SLOT

      const deleteMatch = path.match(/^\/api\/slots\/(\d+)$/);

      if (deleteMatch && method === "DELETE") {
        if (!isAdmin(request, env)) {
          return json({
            success: false,
            error: "Unauthorized"
          }, 401);
        }

        const id = Number(deleteMatch[1]);

        const active = await env.DB.prepare(`
          SELECT id
          FROM bookings
          WHERE slot_id = ?
            AND status IN ('pending', 'confirmed')
          LIMIT 1
        `).bind(id).first();

        if (active) {
          return json({
            success: false,
            error: "Slot has active booking"
          }, 409);
        }

        await env.DB.prepare(`
          UPDATE slots
          SET is_active = 0
          WHERE id = ?
        `).bind(id).run();

        return json({ success: true });
      }

      // STATIC WEBSITE

      if (!path.startsWith("/api/")) {
        return env.ASSETS.fetch(request);
      }

      return json({
        success: false,
        error: "Endpoint not found"
      }, 404);

    } catch (error) {
      console.error("API error:", error);

      return json({
        success: false,
        error: "Server error"
      }, 500);
    }
  }
};
