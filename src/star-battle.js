import { Markup } from 'telegraf';
import { pool, getBoundGroup } from './db.js';
import { isProjectOwner } from './permissions.js';

const MIN_SECONDS = 60;
const MAX_SECONDS = 86400;

function parseDuration(raw) {
  const match = /^(\d+)(s|m|h)$/i.exec(raw || '');
  if (!match) return null;
  const amount = Number(match[1]);
  const seconds = amount * ({ s: 1, m: 60, h: 3600 }[match[2].toLowerCase()]);
  return Number.isSafeInteger(seconds) && seconds >= MIN_SECONDS && seconds <= MAX_SECONDS ? seconds : null;
}

function durationLabel(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h ? h + ' ч' : '', m ? m + ' мин' : '', s ? s + ' сек' : ''].filter(Boolean).join(' ');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[c]));
}

function mention(user) {
  const name = String(user.first_name || user.username || 'Участник').replace(/[<>]/g, '');
  return user.username ? '@' + user.username : '<a href="tg://user?id=' + user.id + '">' + name + '</a>';
}

function formatRank(ranking) {
  const medals = ['🥇', '🥈', '🥉'];
  if (!ranking.length) return 'Пока нет данных.';
  return ranking.slice(0, 3).map((u, i) => medals[i] + ' ' + u.name).join('\n');
}

function renderEventCard(event, finished = false) {
  const remaining = finished ? 0 : Math.max(0, Math.ceil((new Date(event.ends_at).getTime() - Date.now()) / 1000));
  const duration = Number(event.duration_seconds);
  const elapsed = Math.max(0, duration - remaining);
  const progress = Math.min(10, Math.max(0, Math.floor((elapsed / duration) * 10)));
  const bar = '▰'.repeat(progress) + '▱'.repeat(10 - progress);
  const infinityMode = Boolean(event.is_infinity);
  const freeMode = Boolean(event.is_free);
  const safeMode = Boolean(event.safe_mode);
  const inFinalMinute = !finished && !infinityMode && event.scheduled_end_at && new Date(event.scheduled_end_at).getTime() - Date.now() <= 60000;
  const state = finished ? '🏁 ЗАВЕРШЁН' : (infinityMode ? (freeMode ? '🆓 FREE INFINITY' : '🔁 INFINITY MODE') : (inFinalMinute ? '⚡ ФИНАЛЬНАЯ МИНУТА' : (freeMode ? '🆓 FREE MODE' : '🟢 АКТИВЕН')));
  const rank = Array.isArray(event.ranking) ? event.ranking : [];
  const prizeLine = event.prize_text ? '🎁 <b>Приз:</b> ' + escapeHtml(event.prize_text) + '\n' : '';
  return (freeMode ? (infinityMode ? '🆓 <b>STAR BATTLE FREE INFINITY</b>\n' : '🆓 <b>STAR BATTLE FREE</b>\n') : '⭐ <b>STAR BATTLE</b>\n') + prizeLine +
    '━━━━━━━━━━━━━━━━━━\n' +
    state + '\n' +
    '⏳ Осталось: <b>' + durationLabel(remaining) + '</b>\n' +
    (infinityMode ? (freeMode ? '🔄 Таймер сбрасывается после каждого успешного бесплатного перебива.\n' : '🔄 После каждого нового платного сообщения таймер сбрасывается на ' + durationLabel(duration) + '.\n') : '') +
    bar + '\n' +
    '🏆 <b>Текущий топ-3</b>\n' + formatRank(rank) + '\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    '<i>' + (safeMode ? 'Safe Mode: статус раз в 60 секунд.' : 'Обычный режим: статус раз в 20 секунд.') + ' Участие добровольное.</i>';
}

async function refreshActiveStatuses(bot) {
  const result = await pool.query(
    "SELECT id, chat_id, duration_seconds, ends_at, scheduled_end_at, ranking, status_message_id, prize_text, is_infinity, is_free, safe_mode FROM honey_star_events WHERE status='active' AND ends_at > NOW() AND (last_status_at IS NULL OR last_status_at <= NOW() - CASE WHEN safe_mode THEN INTERVAL '60 seconds' ELSE INTERVAL '20 seconds' END)"
  );
  for (const event of result.rows) {
    const statusMessage = await bot.telegram.sendMessage(
      event.chat_id,
      renderEventCard(event),
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Обновить сейчас', 'starbattle:refresh')]]) }
    ).catch((error) => {
      console.error('[star battle status send]', error.description || error.message);
      return null;
    });
    if (statusMessage) {
      await pool.query('UPDATE honey_star_events SET status_message_id=$2, last_status_at=NOW() WHERE id=$1', [event.id, statusMessage.message_id]);
    }
  }
}

async function notifyFinalMinute(bot) {
  const result = await pool.query(
    "UPDATE honey_star_events SET final_minute_notified_at=NOW() WHERE status='active' AND final_minute_notified_at IS NULL AND scheduled_end_at <= NOW() + INTERVAL '60 seconds' AND ends_at > NOW() RETURNING chat_id"
  );
  for (const event of result.rows) {
    await bot.telegram.sendMessage(
      event.chat_id,
      '⚡ <b>НАЧАЛАСЬ ФИНАЛЬНАЯ МИНУТА STAR BATTLE!</b>\n\nСобытие завершится в случайный момент в течение этой минуты. После автоматического завершения рейтинг сразу фиксируется, а бот публикует итоговый ТОП-3.',
      { parse_mode: 'HTML' }
    ).catch((error) => console.error('[star battle final minute notice]', error.description || error.message));
  }
}

async function finishExpired(bot) {
  const result = await pool.query(
    "UPDATE honey_star_events SET status='finished' WHERE status='active' AND ends_at <= NOW() RETURNING id, chat_id, ranking, duration_seconds, ends_at, status_message_id, prize_text, is_free"
  );
  for (const event of result.rows) {
    const ranking = Array.isArray(event.ranking) ? event.ranking : [];
    const finalText = '🏁 <b>STAR BATTLE ЗАВЕРШЁН!</b>\n\n' +
      (event.prize_text ? '🎁 <b>Приз:</b> ' + escapeHtml(event.prize_text) + '\n\n' : '') +
      (ranking.length ? '🏆 Итоговый топ-3:\n' + formatRank(ranking) : 'В этот раз данных для рейтинга нет.') +
      '\n\nИтоги зафиксированы автоматически.';
    await bot.telegram.sendMessage(event.chat_id, finalText, { parse_mode: 'HTML' }).catch(() => {});
  }
}

export function registerStarBattle(bot) {

  bot.command('startfreebattle', async (ctx) => {
    if (!['group', 'supergroup'].includes(ctx.chat?.type)) return ctx.reply('Запусти команду в подключённой группе.');
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Команда доступна только владельцу или подвладельцу HoneyBot.');
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return ctx.reply('Это не подключённая группа HoneyBot.');

    const commandMatch = /^\/startfreebattle(?:@\w+)?\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(ctx.message.text.trim());
    const duration = parseDuration(commandMatch?.[1]);
    const prizeText = (commandMatch?.[2] || '').replace(/^приз\s*:\s*/i, '').trim().slice(0, 200);
    if (!duration) return ctx.reply('Использование: /startfreebattle 5m Приз: титул победителя\nДлительность: от 1 минуты до 24 часов.');
    const existing = await pool.query("SELECT id FROM honey_star_events WHERE chat_id=$1 AND status IN ('pending','active')", [ctx.chat.id]);
    if (existing.rowCount) return ctx.reply('Уже есть подготовленный или активный Star Battle. Сначала заверши его командой /starbattle_stop.');
    const created = await pool.query(
      "INSERT INTO honey_star_events (chat_id,status,duration_seconds,created_by,prize_text,is_infinity,is_free) VALUES ($1,'pending',$2,$3,$4,FALSE,TRUE) RETURNING id",
      [ctx.chat.id, duration, ctx.from.id, prizeText || null]
    );
    const id = created.rows[0].id;
    await ctx.reply(
      '🆓 <b>STAR BATTLE FREE — ПОДГОТОВКА</b>\n\n' +
      '⏱ Длительность: <b>' + durationLabel(duration) + '</b>\n' +
      (prizeText ? '🎁 Приз: <b>' + escapeHtml(prizeText) + '</b>\n' : '') +
      '\nУчастники соревнуются бесплатными обычными сообщениями. Каждого участника можно засчитать один раз; новое сообщение другого участника поднимает его на первое место. Таймер фиксированный и не сбрасывается. В последнюю минуту завершение произойдёт в случайный момент.\n\n' +
      'Stars и платные сообщения не нужны.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🛡 Safe Mode — статус раз в 60 сек', 'starbattle:safe:' + id)],
        [Markup.button.callback('⚡ Обычный режим — статус раз в 20 сек', 'starbattle:normal:' + id)],
        [Markup.button.callback('✖ Отмена', 'starbattle:cancel:' + id)]
      ]) }
    );
  });

  bot.command('startfreeinfinity', async (ctx) => {
    if (!['group', 'supergroup'].includes(ctx.chat?.type)) return ctx.reply('Запусти команду в подключённой группе.');
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Команда доступна только владельцу или подвладельцу HoneyBot.');
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return ctx.reply('Это не подключённая группа HoneyBot.');

    const commandMatch = /^\/startfreeinfinity(?:@\w+)?\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(ctx.message.text.trim());
    const duration = parseDuration(commandMatch?.[1]);
    const prizeText = (commandMatch?.[2] || '').replace(/^приз\s*:\s*/i, '').trim().slice(0, 200);
    if (!duration) return ctx.reply('Использование: /startfreeinfinity 5m Приз: титул победителя\nДлительность: от 1 минуты до 24 часов.');
    const existing = await pool.query("SELECT id FROM honey_star_events WHERE chat_id=$1 AND status IN ('pending','active')", [ctx.chat.id]);
    if (existing.rowCount) return ctx.reply('Уже есть подготовленный или активный Star Battle. Сначала заверши его командой /starbattle_stop.');
    const created = await pool.query(
      "INSERT INTO honey_star_events (chat_id,status,duration_seconds,created_by,prize_text,is_infinity,is_free) VALUES ($1,'pending',$2,$3,$4,TRUE,TRUE) RETURNING id",
      [ctx.chat.id, duration, ctx.from.id, prizeText || null]
    );
    const id = created.rows[0].id;
    await ctx.reply(
      '🆓 <b>STAR BATTLE FREE INFINITY — ПОДГОТОВКА</b>\n\n' +
      '⏱ Таймер: <b>' + durationLabel(duration) + '</b>\n' +
      (prizeText ? '🎁 Приз: <b>' + escapeHtml(prizeText) + '</b>\n' : '') +
      '\nУчастник перебивает текущего лидера обычным сообщением в чате. Повторные сообщения лидера подряд не продлевают таймер. Когда другой участник перебивает лидера, таймер сбрасывается на полный интервал. Если за это время никто не перебьёт лидера, ивент завершится.\n\n' +
      '💡 Полностью бесплатный режим: Stars и платные сообщения не требуются.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🛡 Включить Safe Mode (60 сек)', 'starbattle:safe:' + id)],
        [Markup.button.callback('⚡ Обычный режим (20 сек)', 'starbattle:normal:' + id)],
        [Markup.button.callback('✖ Отмена', 'starbattle:cancel:' + id)]
      ]) }
    );
  });



  bot.command('startstarbattleinfinity', async (ctx) => {
    if (!['group', 'supergroup'].includes(ctx.chat?.type)) return ctx.reply('Запусти команду в подключённой группе.');
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Команда доступна только владельцу или подвладельцу HoneyBot.');
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return ctx.reply('Это не подключённая группа HoneyBot.');

    const commandMatch = /^\/startstarbattleinfinity(?:@\w+)?\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(ctx.message.text.trim());
    const duration = parseDuration(commandMatch?.[1]);
    const prizeText = (commandMatch?.[2] || '').replace(/^приз\s*:\s*/i, '').trim().slice(0, 200);
    if (!duration) return ctx.reply('Использование: /startstarbattleinfinity 5m Приз: символический титул\\nДлительность: от 1 минуты до 24 часов.');
    const existing = await pool.query("SELECT id FROM honey_star_events WHERE chat_id=$1 AND status IN ('pending','active')", [ctx.chat.id]);
    if (existing.rowCount) return ctx.reply('Уже есть подготовленный или активный Star Battle. Сначала заверши его командой /starbattle_stop.');
    const created = await pool.query(
      "INSERT INTO honey_star_events (chat_id,status,duration_seconds,created_by,prize_text,is_infinity) VALUES ($1,'pending',$2,$3,$4,TRUE) RETURNING id",
      [ctx.chat.id, duration, ctx.from.id, prizeText || null]
    );
    const id = created.rows[0].id;
    await ctx.reply(
      '⭐ <b>STAR BATTLE INFINITY — ПОДГОТОВКА</b>\\n\\n' +
      '⏱ Таймер: <b>' + durationLabel(duration) + '</b>\\n' +
      (prizeText ? '🎁 Приз: <b>' + escapeHtml(prizeText) + '</b>\\n' : '') +
      '\\nКаждое новое платное сообщение Stars от участника сбрасывает таймер на полный указанный интервал. Если в течение интервала никто не отправит новое платное сообщение, ивент завершится.\\n\\n' +
      'Перед запуском включи платные сообщения Stars в настройках группы и подтверди это кнопкой. Участие добровольное; приз должен быть символическим, без денежной или материальной стоимости.',
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🛡 Включить Safe Mode (60 сек)', 'starbattle:safe:' + id)],
        [Markup.button.callback('⚡ Обычный режим (20 сек)', 'starbattle:normal:' + id)],
        [Markup.button.callback('✖ Отмена', 'starbattle:cancel:' + id)]
      ]) }
    );
  });


  bot.command('starbattle', async (ctx) => {
    if (!['group', 'supergroup'].includes(ctx.chat?.type)) return ctx.reply('Запусти команду в подключённой группе.');
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Команда доступна только владельцу или подвладельцу HoneyBot.');
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return ctx.reply('Это не подключённая группа HoneyBot.');

    const commandMatch = /^\/starbattle(?:@\w+)?\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(ctx.message.text.trim());
    const duration = parseDuration(commandMatch?.[1]);
    const prizeText = (commandMatch?.[2] || '').replace(/^приз\s*:\s*/i, '').trim().slice(0, 200);
    if (!duration) return ctx.reply('Использование: /starbattle 5m Приз: звание победителя\nДлительность: от 1 минуты до 24 часов.');
    if (prizeText && /(?:сом|руб|доллар|usd|kgs|денег|деньги|₽|\$|€)/i.test(prizeText)) {
      return ctx.reply('Для этого Stars-ивента можно указать только символический приз без денежной или материальной стоимости.');
    }

    const existing = await pool.query(
      "SELECT id FROM honey_star_events WHERE chat_id=$1 AND status IN ('pending','active')",
      [ctx.chat.id]
    );
    if (existing.rowCount) return ctx.reply('Уже есть подготовленный или активный Star Battle. Сначала заверши его командой /starbattle_stop.');

    const created = await pool.query(
      "INSERT INTO honey_star_events (chat_id,status,duration_seconds,created_by,prize_text) VALUES ($1,'pending',$2,$3,$4) RETURNING id",
      [ctx.chat.id, duration, ctx.from.id, prizeText || null]
    );
    const id = created.rows[0].id;
    await ctx.reply(
      '⭐ <b>ПОДГОТОВКА STAR BATTLE</b>\n\n' +
      'Длительность: <b>' + durationLabel(duration) + '</b>\n' +
      (prizeText ? '🎁 Приз: <b>' + escapeHtml(prizeText) + '</b>\n' : '') + '\n' +
      'Перед запуском включи платные сообщения Stars в настройках группы. Затем нажми подтверждение ниже.\n' +
      '<i>Бот не может самостоятельно проверить переключатель настроек — он принимает твоё подтверждение. Рейтинг обновляется только по сообщениям, в которых Telegram передал paid_star_count.</i>\n\n' +
      '⚡ В последнюю минуту событие завершится в случайный момент. Это правило объявляется до запуска; после завершения рейтинг фиксируется автоматически.\n' +
      '<i>Приз — только символический, без денежной или материальной стоимости.</i>\n\nУчастие добровольное. Не отправляйте платные сообщения под давлением.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('🛡 Safe Mode — статус раз в 60 сек', 'starbattle:safe:' + id)],
          [Markup.button.callback('⚡ Обычный режим — раз в 20 сек', 'starbattle:normal:' + id)],
          [Markup.button.callback('✖ Отмена', 'starbattle:cancel:' + id)]
        ])
      }
    );
  });

  bot.action(/^starbattle:(safe|normal|cancel):(\d+)$/, async (ctx) => {
    const action = ctx.match[1];
    const id = ctx.match[2];
    if (!isProjectOwner(ctx.from?.id)) return ctx.answerCbQuery('Только владелец или подвладелец может подтвердить запуск.', { show_alert: true });

    if (action === 'cancel') {
      const cancelled = await pool.query(
        "UPDATE honey_star_events SET status='cancelled' WHERE id=$1 AND chat_id=$2 AND status='pending' RETURNING id",
        [id, ctx.chat.id]
      );
      await ctx.answerCbQuery(cancelled.rowCount ? 'Подготовка отменена.' : 'Эта подготовка уже завершена.');
      if (cancelled.rowCount) await ctx.editMessageText('✖ Подготовка Star Battle отменена.');
      return;
    }

    const safeMode = action === 'safe';
    const started = await pool.query(
      "UPDATE honey_star_events SET status='active', safe_mode=$3, last_status_at=NOW(), scheduled_end_at=CASE WHEN is_infinity THEN NULL ELSE NOW() + duration_seconds * INTERVAL '1 second' END, ends_at=NOW() + (duration_seconds - CASE WHEN is_infinity THEN 0 ELSE $4 END) * INTERVAL '1 second', final_minute_notified_at=NULL WHERE id=$1 AND chat_id=$2 AND status='pending' RETURNING duration_seconds, ends_at, scheduled_end_at, prize_text, is_infinity, is_free, safe_mode",
      [id, ctx.chat.id, safeMode, Math.floor(Math.random() * 59) + 1]
    );
    if (!started.rowCount) return ctx.answerCbQuery('Ивент уже подтверждён или отменён.', { show_alert: true });
    await ctx.answerCbQuery('Star Battle запущен!');
    await ctx.telegram.sendMessage(ctx.chat.id, '⭐ <b>STAR BATTLE ЗАПУЩЕН</b>\n' + (safeMode ? '🛡 Safe Mode включён: статус раз в 60 секунд.' : '⚡ Обычный режим: статус раз в 20 секунд.'), { parse_mode: 'HTML' });
    const statusMessage = await ctx.telegram.sendMessage(
      ctx.chat.id,
      renderEventCard({
        duration_seconds: started.rows[0].duration_seconds,
        ends_at: started.rows[0].ends_at,
        scheduled_end_at: started.rows[0].scheduled_end_at,
        prize_text: started.rows[0].prize_text,
        is_infinity: started.rows[0].is_infinity,
        is_free: started.rows[0].is_free,
        safe_mode: started.rows[0].safe_mode,
        ranking: []
      }),
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Обновить сейчас', 'starbattle:refresh')]])
      }
    );
    await pool.query(
      'UPDATE honey_star_events SET status_message_id=$2 WHERE id=$1',
      [id, statusMessage.message_id]
    );
  });

  bot.action('starbattle:refresh', async (ctx) => {
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat?.id)) {
      return ctx.answerCbQuery('Эта панель не относится к подключённой группе.');
    }
    const r = await pool.query(
      "SELECT duration_seconds, ends_at, scheduled_end_at, ranking, status, status_message_id, prize_text, is_infinity, is_free, safe_mode FROM honey_star_events WHERE chat_id=$1 ORDER BY id DESC LIMIT 1",
      [ctx.chat.id]
    );
    if (!r.rowCount || r.rows[0].status !== 'active') {
      return ctx.answerCbQuery('Активного ивента нет.');
    }
    await ctx.editMessageText(renderEventCard(r.rows[0]), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Обновить сейчас', 'starbattle:refresh')]])
    }).catch(() => {});
    await ctx.answerCbQuery('Статус обновлён.');
  });

  bot.command('starbattle_help', async (ctx) => {
    await ctx.reply(
      '⭐ <b>STAR BATTLE — команды</b>\n\n' +
      '/starbattle 10m Приз: звание победителя — обычный ивент\n' +
      '/startstarbattleinfinity 5m Приз: титул — платный Infinity\n' +
      '/startfreebattle 5m Приз: титул — обычный бесплатный ивент\n' +
      '/startfreeinfinity 5m Приз: титул — бесплатный перебив без Stars\n' +
      '/starbattle_status — посмотреть статус\n' +
      '/starbattle_stop — остановить (владелец/совладелец)\n' +
      '/starbattle_help — помощь\n\n' +
      'Время: 1m–24h. Перед каждым запуском выбирается Safe Mode (статус раз в 60 секунд) или обычный режим (раз в 20 секунд). Free Battle: бесплатные сообщения, фиксированный таймер и случайное завершение в финальную минуту. Free Infinity: перебив обычным сообщением, без Stars; каждый новый участник сбрасывает таймер. Платный Infinity: таймер сбрасывается после нового платного сообщения.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('starbattle_status', async (ctx) => {
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return;
    const r = await pool.query(
      "SELECT status, duration_seconds, ends_at, scheduled_end_at, ranking, status_message_id, prize_text, is_infinity, is_free, safe_mode FROM honey_star_events WHERE chat_id=$1 ORDER BY id DESC LIMIT 1",
      [ctx.chat.id]
    );
    if (!r.rowCount) return ctx.reply('Star Battle ещё не запускался.');
    const event = r.rows[0];
    if (event.status !== 'active') return ctx.reply('Последний Star Battle: ' + event.status + '.');
    const remaining = Math.max(0, Math.ceil((new Date(event.ends_at).getTime() - Date.now()) / 1000));
    await ctx.reply(renderEventCard(event), {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[Markup.button.callback('🔄 Обновить сейчас', 'starbattle:refresh')]])
    });
  });

  bot.command('starbattle_stop', async (ctx) => {
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Только владелец или подвладелец может остановить ивент.');
    const r = await pool.query(
      "UPDATE honey_star_events SET status='finished' WHERE chat_id=$1 AND status IN ('pending','active') RETURNING ranking, chat_id, duration_seconds, ends_at, status_message_id",
      [ctx.chat.id]
    );
    if (!r.rowCount) return ctx.reply('Нет активного Star Battle.');
    const event = r.rows[0];
    const finalText = '🏁 <b>STAR BATTLE ОСТАНОВЛЕН</b>\n\n' + formatRank(event.ranking || []);
    await ctx.reply(finalText, { parse_mode: 'HTML' });
  });

  bot.on('message', async (ctx, next) => {
    const msg = ctx.message;
    if (!msg?.from || msg.from.is_bot || !['group', 'supergroup'].includes(ctx.chat?.type)) return next();
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat?.id)) return next();

    await finishExpired(bot);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const eventResult = await client.query(
        "SELECT id, ranking, duration_seconds, is_infinity, is_free FROM honey_star_events WHERE chat_id=$1 AND status='active' AND ends_at > NOW() FOR UPDATE",
        [ctx.chat.id]
      );
      if (!eventResult.rowCount) {
        await client.query('ROLLBACK');
        return next();
      }
      const event = eventResult.rows[0];
      const isPaidMessage = Number(msg.paid_star_count || 0) > 0;
      const hasText = Boolean((msg.text || msg.caption || '').trim());
      if (event.is_free ? (!hasText || isPaidMessage || (msg.text || '').startsWith('/')) : !isPaidMessage) {
        await client.query('ROLLBACK');
        return next();
      }
      const previous = Array.isArray(event.ranking) ? event.ranking : [];
      if (event.is_free && previous[0]?.id === msg.from.id) {
        await client.query('ROLLBACK');
        return next();
      }
      const inserted = await client.query(
        'INSERT INTO honey_star_event_messages (chat_id,message_id,event_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING message_id',
        [ctx.chat.id, msg.message_id, event.id]
      );
      if (!inserted.rowCount) {
        await client.query('ROLLBACK');
        return next();
      }
      const nextRanking = [
        { id: msg.from.id, name: mention(msg.from), username: msg.from.username || null },
        ...previous.filter((u) => Number(u.id) !== Number(msg.from.id))
      ].slice(0, 3);
      await client.query('UPDATE honey_star_events SET ranking=$2::jsonb, ends_at=CASE WHEN is_infinity THEN NOW() + duration_seconds * INTERVAL \'1 second\' ELSE ends_at END WHERE id=$1', [event.id, JSON.stringify(nextRanking)]);
      await client.query('COMMIT');

      const currentPlace = nextRanking.findIndex((u) => Number(u.id) === Number(msg.from.id)) + 1;
      // Only announce the sender's result when they are actually in the top three.
      if (currentPlace >= 1 && currentPlace <= 3) {
        const placeLabel = ['первое', 'второе', 'третье'][currentPlace - 1];
        await ctx.reply(
          (event.is_free ? '🆓 ' : '⭐ ') + mention(msg.from) + (event.is_free ? ', ты бесплатно перебил лидера и теперь занимаешь ' : ', после твоего платного сообщения ты занимаешь ') +
          placeLabel + ' место в Star Battle! ' + ['🥇', '🥈', '🥉'][currentPlace - 1],
          { parse_mode: 'HTML' }
        );
      }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('[star battle message]', error);
    } finally {
      client.release();
    }
    return next();
  });

  let lastStatusRefresh = 0;
  const timer = setInterval(async () => {
    try {
      await notifyFinalMinute(bot);
      await finishExpired(bot);
      if (Date.now() - lastStatusRefresh >= 20000) {
        lastStatusRefresh = Date.now();
        await refreshActiveStatuses(bot);
      }
    } catch (error) {
      console.error('[star battle timer]', error.message);
    }
  }, 1000);
  timer.unref?.();
}
