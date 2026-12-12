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

function mention(user) {
  const name = String(user.first_name || user.username || 'Участник').replace(/[<>]/g, '');
  return user.username ? '@' + user.username : '<a href="tg://user?id=' + user.id + '">' + name + '</a>';
}

function formatRank(ranking) {
  const medals = ['🥇', '🥈', '🥉'];
  if (!ranking.length) return 'Пока нет участников — жду первое платное сообщение.';
  return ranking.slice(0, 3).map((u, i) => medals[i] + ' ' + u.name).join('\n');
}

async function finishExpired(bot) {
  const result = await pool.query(
    "UPDATE honey_star_events SET status='finished' WHERE status='active' AND ends_at <= NOW() RETURNING id, chat_id, ranking"
  );
  for (const event of result.rows) {
    const ranking = Array.isArray(event.ranking) ? event.ranking : [];
    await bot.telegram.sendMessage(
      event.chat_id,
      '🏁 <b>STAR BATTLE ЗАВЕРШЁН!</b>\n\n' +
      (ranking.length ? '🏆 Итоговый топ-3:\n' + formatRank(ranking) : 'В этот раз платных сообщений не было.') +
      '\n\nСпасибо за участие! Участие добровольное; не тратьте деньги ради рейтинга.',
      { parse_mode: 'HTML' }
    ).catch((e) => console.error('[star battle finish]', e.message));
  }
}

export function registerStarBattle(bot) {
  bot.command('starbattle', async (ctx) => {
    if (!['group', 'supergroup'].includes(ctx.chat?.type)) return ctx.reply('Запусти команду в подключённой группе.');
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Команда доступна только владельцу или подвладельцу HoneyBot.');
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return ctx.reply('Это не подключённая группа HoneyBot.');

    const args = ctx.message.text.trim().split(/\s+/);
    const duration = parseDuration(args[1]);
    if (!duration) return ctx.reply('Использование: /starbattle 5m\nДлительность: от 1 минуты до 24 часов. Примеры: 5m, 30m, 2h.');

    const existing = await pool.query(
      "SELECT id FROM honey_star_events WHERE chat_id=$1 AND status IN ('pending','active')",
      [ctx.chat.id]
    );
    if (existing.rowCount) return ctx.reply('Уже есть подготовленный или активный Star Battle. Сначала заверши его командой /starbattle_stop.');

    const created = await pool.query(
      "INSERT INTO honey_star_events (chat_id,status,duration_seconds,created_by) VALUES ($1,'pending',$2,$3) RETURNING id",
      [ctx.chat.id, duration, ctx.from.id]
    );
    const id = created.rows[0].id;
    await ctx.reply(
      '⭐ <b>ПОДГОТОВКА STAR BATTLE</b>\n\n' +
      'Длительность: <b>' + durationLabel(duration) + '</b>\n\n' +
      'Перед запуском включи платные сообщения Stars в настройках группы. Затем нажми подтверждение ниже.\n' +
      '<i>Бот не может самостоятельно проверить переключатель настроек — он принимает твоё подтверждение. Рейтинг обновляется только по сообщениям, в которых Telegram передал paid_star_count.</i>\n\n' +
      'Участие добровольное. Не отправляйте платные сообщения ради давления или обещанных денежных призов.',
      {
        parse_mode: 'HTML',
        ...Markup.inlineKeyboard([
          [Markup.button.callback('✅ Подтверждаю, платные сообщения включены — начать', 'starbattle:confirm:' + id)],
          [Markup.button.callback('✖ Отмена', 'starbattle:cancel:' + id)]
        ])
      }
    );
  });

  bot.action(/^starbattle:(confirm|cancel):(\d+)$/, async (ctx) => {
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

    const started = await pool.query(
      "UPDATE honey_star_events SET status='active', ends_at=NOW() + duration_seconds * INTERVAL '1 second' WHERE id=$1 AND chat_id=$2 AND status='pending' RETURNING duration_seconds, ends_at",
      [id, ctx.chat.id]
    );
    if (!started.rowCount) return ctx.answerCbQuery('Ивент уже подтверждён или отменён.', { show_alert: true });
    await ctx.answerCbQuery('Star Battle запущен!');
    await ctx.editMessageText(
      '⭐ <b>STAR BATTLE НАЧАЛСЯ!</b>\n\n' +
      '⏳ Длительность: ' + durationLabel(started.rows[0].duration_seconds) + '\n' +
      '🥇 Первое платное сообщение займёт первое место. Каждое следующее поднимает автора на первое место; топ ограничен тремя участниками.\n\n' +
      '🏆 <b>Текущий топ-3:</b> пока пусто.',
      { parse_mode: 'HTML' }
    );
  });

  bot.command('starbattle_status', async (ctx) => {
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat.id)) return;
    const r = await pool.query(
      "SELECT status, duration_seconds, ends_at, ranking FROM honey_star_events WHERE chat_id=$1 ORDER BY id DESC LIMIT 1",
      [ctx.chat.id]
    );
    if (!r.rowCount) return ctx.reply('Star Battle ещё не запускался.');
    const event = r.rows[0];
    if (event.status !== 'active') return ctx.reply('Последний Star Battle: ' + event.status + '.');
    const remaining = Math.max(0, Math.ceil((new Date(event.ends_at).getTime() - Date.now()) / 1000));
    await ctx.reply('⭐ STAR BATTLE\n⏳ Осталось: ' + durationLabel(remaining) + '\n\n' + formatRank(event.ranking || []));
  });

  bot.command('starbattle_stop', async (ctx) => {
    if (!isProjectOwner(ctx.from?.id)) return ctx.reply('⛔ Только владелец или подвладелец может остановить ивент.');
    const r = await pool.query(
      "UPDATE honey_star_events SET status='finished' WHERE chat_id=$1 AND status IN ('pending','active') RETURNING ranking",
      [ctx.chat.id]
    );
    if (!r.rowCount) return ctx.reply('Нет активного Star Battle.');
    await ctx.reply('🏁 Star Battle остановлен владельцем.\n\n' + formatRank(r.rows[0].ranking || []));
  });

  bot.on('message', async (ctx, next) => {
    const msg = ctx.message;
    if (!msg?.paid_star_count || Number(msg.paid_star_count) <= 0 || !msg.from || msg.from.is_bot) return next();
    const bound = await getBoundGroup();
    if (!bound || String(bound.chat_id) !== String(ctx.chat?.id)) return next();

    await finishExpired(bot);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const eventResult = await client.query(
        "SELECT id, ranking FROM honey_star_events WHERE chat_id=$1 AND status='active' AND ends_at > NOW() FOR UPDATE",
        [ctx.chat.id]
      );
      if (!eventResult.rowCount) {
        await client.query('ROLLBACK');
        return next();
      }
      const event = eventResult.rows[0];
      const inserted = await client.query(
        'INSERT INTO honey_star_event_messages (chat_id,message_id,event_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING message_id',
        [ctx.chat.id, msg.message_id, event.id]
      );
      if (!inserted.rowCount) {
        await client.query('ROLLBACK');
        return next();
      }
      const previous = Array.isArray(event.ranking) ? event.ranking : [];
      const wasLeader = previous[0]?.id === msg.from.id;
      const nextRanking = [
        { id: msg.from.id, name: mention(msg.from), username: msg.from.username || null },
        ...previous.filter((u) => Number(u.id) !== Number(msg.from.id))
      ].slice(0, 3);
      await client.query('UPDATE honey_star_events SET ranking=$2::jsonb WHERE id=$1', [event.id, JSON.stringify(nextRanking)]);
      await client.query('COMMIT');

      const currentPlace = nextRanking.findIndex((u) => Number(u.id) === Number(msg.from.id)) + 1;
      // Only announce the sender's result when they are actually in the top three.
      if (currentPlace >= 1 && currentPlace <= 3) {
        const placeLabel = ['первое', 'второе', 'третье'][currentPlace - 1];
        await ctx.reply(
          '⭐ ' + mention(msg.from) + ', после твоего платного сообщения ты занимаешь ' +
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

  const timer = setInterval(() => finishExpired(bot).catch((e) => console.error('[star battle timer]', e.message)), 15000);
  timer.unref?.();
}
