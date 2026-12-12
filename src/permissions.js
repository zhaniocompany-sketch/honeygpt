import { config } from './config.js';
import { pool, getBoundGroup } from './db.js';

export function isProjectOwner(userId) {
  return Number(userId) === config.ownerId || Number(userId) === config.coOwnerId;
}

export async function isBotModerator(ctx, userId) {
  if (isProjectOwner(userId)) return true;

  const result = await pool.query(
    'SELECT 1 FROM moderators WHERE user_id = $1',
    [userId]
  );
  if (result.rowCount) return true;

  try {
    const member = await ctx.telegram.getChatMember(ctx.chat.id, userId);
    return ['creator', 'administrator'].includes(member.status);
  } catch {
    return false;
  }
}

export async function requireModerator(ctx) {
  const bound = await getBoundGroup();
  if (!ctx.chat || !bound || String(bound.chat_id) !== String(ctx.chat.id)) {
    await ctx.reply('Эта команда работает только в подключённой группе HoneyBot.');
    return false;
  }
  if (!ctx.from || !(await isBotModerator(ctx, ctx.from.id))) {
    await ctx.reply('⛔ Недостаточно прав для этой команды.');
    return false;
  }
  return true;
}

export async function requireProjectOwner(ctx) {
  if (!ctx.from || !isProjectOwner(ctx.from.id)) {
    await ctx.reply('⛔ Эта команда доступна только владельцу или подвладельцу HoneyBot.');
    return false;
  }
  return true;
}

export async function requireGroupOwner(ctx) {
  const bound = await getBoundGroup();
  if (!ctx.chat || !bound || String(bound.chat_id) !== String(ctx.chat.id)) {
    await ctx.reply('Эта команда работает только в подключённой группе HoneyBot.');
    return false;
  }
  if (!ctx.from) {
    await ctx.reply('Не удалось определить пользователя или группу.');
    return false;
  }
  if (isProjectOwner(ctx.from.id)) return true;

  const result = await pool.query(
    'SELECT creator_id FROM bot_group WHERE singleton_id = 1 AND chat_id = $1 AND active = TRUE',
    [ctx.chat.id]
  );
  if (result.rows[0]?.creator_id && String(result.rows[0].creator_id) === String(ctx.from.id)) {
    return true;
  }

  await ctx.reply('⛔ Команда доступна только владельцу группы или владельцу/подвладельцу HoneyBot.');
  return false;
}
