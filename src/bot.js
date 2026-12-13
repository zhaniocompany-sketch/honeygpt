import { Telegraf, Markup } from 'telegraf';
import { config } from './config.js';
import {
  pool, getBoundGroup, bindGroup, upsertMember, recordMessage
} from './db.js';
import { isProjectOwner, isBotModerator, requireModerator, requireGroupOwner } from './permissions.js';
import { registerStarBattle } from './star-battle.js';
import { registerDuelGames } from './duel-games.js';
import { askHoneyAI, resetHoneyAI } from './honey-ai.js';

const SHOP_ITEMS = {
  honey_badge: { name: 'Значок пчелы', cost: 25000, description: 'Коллекционный значок', type: 'collectible', icon: '🐝' },
  honey_box: { name: 'Медовый сундук', cost: 75000, description: 'Коллекционный сувенир', type: 'collectible', icon: '📦' },
  lucky_clover: { name: 'Клевер удачи', cost: 150000, description: 'Коллекционный сувенир', type: 'collectible', icon: '🍀' },
  title_pro: { name: 'Титул «Профи»', cost: 250000, description: 'Украшает профиль', type: 'title', icon: '🏆' },
  title_legend: { name: 'Титул «Легенда»', cost: 2500000, description: 'Редкий титул профиля', type: 'title', icon: '👑' },
  pet_bee: { name: 'Питомец-пчёлка', cost: 750000, description: 'Показывается в профиле', type: 'pet', icon: '🐝' },
  pet_bumble: { name: 'Питомец-шмель', cost: 1500000, description: 'Показывается в профиле', type: 'pet', icon: '🐻' },
  frame_gold: { name: 'Золотая рамка', cost: 1000000, description: 'Золотой стиль профиля', type: 'frame', icon: '🟨' },
  frame_neon: { name: 'Неоновая рамка', cost: 3000000, description: 'Неоновый стиль профиля', type: 'frame', icon: '💠' }
};

const bot = new Telegraf(config.botToken);
registerStarBattle(bot);
registerDuelGames(bot);

// Track every ordinary group message, including bot commands. This middleware
// must be registered before command handlers so they cannot bypass the counter.
bot.on('message', async (ctx, next) => {
  if (['group', 'supergroup'].includes(ctx.chat?.type) &&
      ctx.from && !ctx.from.is_bot) {
    try {
      const bound = await getBoundGroup();
      if (bound && String(bound.chat_id) === String(ctx.chat.id)) {
        await recordMessage(ctx.chat.id, ctx.from);
      }
    } catch (error) {
      console.error('[message tracking]', error.message);
    }
  }
  return next();
});

// AI-команда !хоней: контекст хранится отдельно для каждого участника и чата.
bot.on('text', async (ctx, next) => {
  const message = ctx.message;
  const text = message?.text || '';
  if (!['group', 'supergroup'].includes(ctx.chat?.type) ||
      !ctx.from || ctx.from.is_bot) {
    return next();
  }

  const command = /^!хоней(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!command) return next();

  const prompt = (command[1] || '').trim();
  if (!prompt) {
    return ctx.reply('🍯 Напиши так: !хоней [твой вопрос]. Чтобы очистить память диалога: !хоней сброс');
  }

  if (/^(?:сброс|reset)$/i.test(prompt)) {
    resetHoneyAI(ctx.chat.id, ctx.from.id);
    return ctx.reply('🍯 Ладно-ладно! Я очистила нашу историю. Начнём заново.');
  }

  if (prompt.length > 1200) {
    return ctx.reply('🍯 Слишком длинное сообщение. Максимум — 1200 символов.');
  }

  try {
    await ctx.sendChatAction('typing');
    const answer = await askHoneyAI({
      chatId: ctx.chat.id,
      userId: ctx.from.id,
      userName: ctx.from.first_name || 'участник',
      prompt
    });
    await ctx.reply(answer, {
      reply_parameters: { message_id: message.message_id }
    });
  } catch (error) {
    console.error('[honey ai]', error);
    const messageText = error.code === 'RATE_LIMIT'
      ? '🍯 Эй, не торопись! Дай мне несколько секунд подумать.'
      : error.code === 'NOT_CONFIGURED'
        ? '🍯 Мой ИИ пока не подключён. Администратор должен настроить AI_BASE_URL, AI_MODEL и ключ AI_API_KEY в Environment.'
        : '🍯 Упс… я сейчас не могу ответить. Попробуй немного позже.';
    await ctx.reply(messageText, {
      reply_parameters: { message_id: message.message_id }
    });
  }
});

// Игровой оракул: отвечает только когда участника явно спрашивают через «Хоней».
const honeyAnswers = [
  '✅ Да.',
  '❌ Нет.',
  '🤏 Частично.',
  '🤔 Не уверен.',
  '🟡 Скорее да, но есть нюансы.',
  '🔵 Скорее нет.',
  '🍯 Хоней пока воздерживается от ответа.',
  '🎲 Мой медовый прогноз — возможно!'
];
const honeyQuestionCooldowns = new Map();

bot.on('text', async (ctx, next) => {
  const message = ctx.message;
  const text = message?.text || '';
  if (!['group', 'supergroup'].includes(ctx.chat?.type) ||
      !ctx.from || ctx.from.is_bot || text.startsWith('/')) {
    return next();
  }

  // Формат: «Хоней, Дима хороший?» / «Honey, это правда?»
  const addressed = /^\s*(?:хоней|хани|honey)\s*[,!:—-]\s*(.+)$/i.exec(text);
  if (!addressed) return next();

  const question = addressed[1].trim();
  if (!question || question.length < 3 || !/[?？]$/.test(question)) return next();

  const key = String(ctx.chat.id);
  const now = Date.now();
  const last = honeyQuestionCooldowns.get(key) || 0;
  if (now - last < 2500) return;
  honeyQuestionCooldowns.set(key, now);

  const answer = honeyAnswers[Math.floor(Math.random() * honeyAnswers.length)];
  await ctx.reply(answer, { reply_parameters: { message_id: message.message_id } });
});

function isGroup(ctx) {
  return ['group', 'supergroup'].includes(ctx.chat?.type);
}

async function ensureBoundGroup(ctx) {
  const group = await getBoundGroup();
  return group && String(group.chat_id) === String(ctx.chat?.id);
}

async function logAction(actorId, targetId, action, reason = null) {
  await pool.query(
    `INSERT INTO moderation_logs (actor_id, target_id, action, reason)
     VALUES ($1, $2, $3, $4)`,
    [actorId, targetId, action, reason]
  );
}

function repliedUser(ctx) {
  const user = ctx.message?.reply_to_message?.from;
  if (!user || user.is_bot) return null;
  return user;
}

async function requireReplyTarget(ctx) {
  const target = repliedUser(ctx);
  if (!target) {
    await ctx.reply('Ответь на сообщение участника этой командой.');
    return null;
  }
  if (target.id === ctx.from.id) {
    await ctx.reply('Нельзя применить это действие к самому себе.');
    return null;
  }
  return target;
}

async function protectModerationTarget(ctx, target) {
  if (isProjectOwner(target.id)) {
    await ctx.reply('⛔ Нельзя применять модерацию к владельцу или подвладельцу HoneyBot.');
    return false;
  }

  let targetMember;
  try {
    targetMember = await ctx.telegram.getChatMember(ctx.chat.id, target.id);
  } catch {
    await ctx.reply('Не удалось проверить статус участника. Действие отменено.');
    return false;
  }

  if (['creator', 'administrator'].includes(targetMember.status)) {
    await ctx.reply('⛔ Нельзя применять это действие к владельцу или администратору Telegram-группы.');
    return false;
  }

  const moderator = await pool.query(
    'SELECT 1 FROM moderators WHERE user_id = $1',
    [target.id]
  );
  if (moderator.rowCount) {
    await ctx.reply('⛔ Нельзя применять это действие к модератору HoneyBot.');
    return false;
  }

  return true;
}

async function ensureBotAdmin(ctx, permission) {
  const me = await ctx.telegram.getMe();
  const member = await ctx.telegram.getChatMember(ctx.chat.id, me.id);
  if (member.status !== 'administrator') {
    await ctx.reply('Мне нужны права администратора в этой группе.');
    return false;
  }
  if (permission && member[permission] !== true) {
    await ctx.reply(`У меня отсутствует необходимое право Telegram: ${permission}.`);
    return false;
  }
  return true;
}

bot.start(async (ctx) => {
  await ctx.reply('🍯 HoneyBot готов к работе. Добавь меня в одну группу и выдай права администратора.');
});

bot.command('id', async (ctx) => {
  await ctx.reply(`Ваш Telegram ID: ${ctx.from.id}\nChat ID: ${ctx.chat.id}`);
});

bot.command('help', async (ctx) => {
  await ctx.reply(
`🍯 HONEYBOT — КОМАНДЫ

ОБЩИЕ
/help — список команд
!хоней [текст] — спросить ИИ Хоней
/panel — панель управления
/id — ваши ID
/stats — статистика группы

ПРОФИЛЬ И HONEYCOIN
/profile — профиль
/balance — баланс
/daily — ежедневная награда
/top — рейтинг

ИГРЫ
/games — игровые команды
/dice — бросок кубика
/rps — камень, ножницы, бумага
/duel — PvP-вызов участнику (rps, dice, guess)
/guess — угадай число от 1 до 5
/quiz — викторина
/ttt — крестики-нолики против бота
/cards — вытянуть карту
/race — пчелиные гонки
/treasure — поиск ежедневного сокровища
/bowling • /basket • /football — анимированные игры Telegram
/spin — анимированный бросок

ЭКОНОМИКА И ПРОГРЕСС
/daily — ежедневные 10 025 HC
/quest — награда за ежедневное задание
/pay СУММА — перевод (ответом на сообщение)
/shop — магазин
/buy ПРЕДМЕТ — купить предмет
/inventory — инвентарь
/equip КЛЮЧ — надеть косметику
/collection — коллекция
/level — уровень и опыт
/topxp — рейтинг опыта

МОДЕРАЦИЯ (ответом на сообщение)
/mute [минуты] [причина]
/unmute
/ban [причина]
/unban TELEGRAM_ID — разблокировать
/kick
/warn [причина]
/warns
/clearwarns

УПРАВЛЕНИЕ
/mod_add — добавить модератора (ответом)
/mod_remove — снять модератора (ответом)

🍯 HoneyBot — помощник вашей группы.`
  );
});

bot.command('panel', async (ctx) => {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) {
    return ctx.reply('Панель доступна только в подключённой группе.');
  }
  const buttons = [
    [Markup.button.callback('📊 Статистика', 'panel:stats')],
    [Markup.button.callback('🍯 Мой баланс', 'panel:balance')],
    [Markup.button.callback('🎮 Игры', 'panel:games')],
    [Markup.button.callback('🛒 Магазин', 'panel:shop'), Markup.button.callback('🎒 Инвентарь', 'panel:inventory')],
    [Markup.button.callback('👤 Профиль', 'panel:profile')],
    [Markup.button.callback('📖 Команды', 'panel:help')]
  ];
  if (await isBotModerator(ctx, ctx.from.id)) {
    buttons.unshift([Markup.button.callback('🛡️ Проверка прав бота', 'panel:permissions')]);
  }
  await ctx.reply('🍯 HONEYBOT CONTROL PANEL\nВыбери раздел:', Markup.inlineKeyboard(buttons));
});

bot.action('panel:stats', async (ctx) => {
  await ctx.answerCbQuery();
  await sendStats(ctx);
});
bot.action('panel:balance', async (ctx) => {
  await ctx.answerCbQuery();
  await sendBalance(ctx);
});
bot.action('panel:games', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply('🎮 ИГРОВОЙ ЦЕНТР\\n/dice • /rps • /guess • /quiz • /ttt • /cards • /race • /treasure');
});
bot.action('panel:economy', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply('🍯 ЭКОНОМИКА\\n/daily • /quest • /pay • /shop • /buy • /inventory • /level • /top • /topxp');
});
bot.action('panel:shop', async (ctx) => { await ctx.answerCbQuery(); await sendShop(ctx); });
bot.action('panel:inventory', async (ctx) => { await ctx.answerCbQuery(); await sendInventory(ctx); });
bot.action('panel:profile', async (ctx) => { await ctx.answerCbQuery(); await sendProfile(ctx); });
bot.action('panel:help', async (ctx) => {
  await ctx.answerCbQuery();
  await ctx.reply('Используй /help для просмотра всех команд.');
});
bot.action('panel:permissions', async (ctx) => {
  await ctx.answerCbQuery();
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return;
  if (!(await isBotModerator(ctx, ctx.from.id))) return;
  const me = await ctx.telegram.getMe();
  const member = await ctx.telegram.getChatMember(ctx.chat.id, me.id);
  await ctx.reply(`Статус бота: ${member.status}\nУдаление сообщений: ${Boolean(member.can_delete_messages)}\nБлокировка участников: ${Boolean(member.can_restrict_members)}`);
});

async function sendStats(ctx) {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Группа не подключена.');
  const totals = await pool.query(`
    SELECT COUNT(*)::int AS users,
           COALESCE(SUM(message_count), 0)::bigint AS messages,
           COUNT(*) FILTER (WHERE last_seen_at > NOW() - INTERVAL '24 hours')::int AS active
    FROM group_members WHERE chat_id = $1
  `, [ctx.chat.id]);
  const row = totals.rows[0];
  await ctx.reply(
    `📊 СТАТИСТИКА ГРУППЫ\n\n` +
    `Участников, замеченных ботом: ${row.users}\n` +
    `Активных за 24 часа: ${row.active}\n` +
    `Сообщений с момента подключения: ${row.messages}`
  );
}

bot.command('stats', sendStats);

async function sendBalance(ctx) {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Команда доступна в подключённой группе.');
  await upsertMember(ctx.chat.id, ctx.from);
  const result = await pool.query(
    'SELECT honeycoin FROM group_members WHERE chat_id = $1 AND user_id = $2',
    [ctx.chat.id, ctx.from.id]
  );
  await ctx.reply(`🍯 Ваш баланс: ${result.rows[0]?.honeycoin ?? 0} HC`);
}
bot.command('balance', sendBalance);

async function sendProfile(ctx) {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Команда доступна в подключённой группе.');
  await upsertMember(ctx.chat.id, ctx.from);
  const r = await pool.query('SELECT honeycoin,message_count,joined_at,xp,equipped_title,equipped_pet,equipped_frame,daily_streak FROM group_members WHERE chat_id=$1 AND user_id=$2',[ctx.chat.id,ctx.from.id]);
  const p=r.rows[0], xp=Number(p.xp), level=Math.floor(xp/100)+1, progress=xp%100;
  const bar='▰'.repeat(Math.floor(progress/10))+'▱'.repeat(10-Math.floor(progress/10));
  const cosmetic=(key)=>key ? (SHOP_ITEMS[key]?.name || key) : 'не выбрано';
  await ctx.reply(`🍯 HONEY PROFILE\n━━━━━━━━━━━━━━\n👤 ${ctx.from.first_name}\n🏷️ ${cosmetic(p.equipped_title)}\n🐾 ${cosmetic(p.equipped_pet)}\n🖼️ ${cosmetic(p.equipped_frame)}\n\n⭐ Уровень ${level}\n${bar} ${progress}/100 XP\n🍯 Баланс: ${p.honeycoin} HC\n💬 Сообщений: ${p.message_count}\n🔥 Серия daily: ${p.daily_streak||0} дн.\n📅 В системе с ${new Date(p.joined_at).toLocaleDateString('ru-RU')}\n━━━━━━━━━━━━━━`, Markup.inlineKeyboard([[Markup.button.callback('🛍️ Магазин','panel:shop')],[Markup.button.callback('🎒 Инвентарь','panel:inventory')]]));
}
bot.command('profile', sendProfile);

bot.command('daily', async (ctx) => {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Команда доступна в подключённой группе.');
  await upsertMember(ctx.chat.id, ctx.from);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const r = await client.query(
      `UPDATE group_members
       SET honeycoin = honeycoin + 10025, daily_claimed_at = NOW(), daily_streak = CASE WHEN daily_claimed_at >= NOW() - INTERVAL '48 hours' THEN daily_streak + 1 ELSE 1 END
       WHERE chat_id = $1 AND user_id = $2
         AND (daily_claimed_at IS NULL OR daily_claimed_at <= NOW() - INTERVAL '24 hours')
       RETURNING honeycoin`,
      [ctx.chat.id, ctx.from.id]
    );
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      return ctx.reply('⏳ Ежедневная награда уже получена. Попробуй позже.');
    }
    await client.query(
      `INSERT INTO economy_transactions (user_id, amount, transaction_type, note)
       VALUES ($1, 10025, 'daily', 'Daily reward')`,
      [ctx.from.id]
    );
    await client.query('COMMIT');
    await ctx.reply(`🍯 Получено 10 025 HC!\nБаланс: ${r.rows[0].honeycoin} HC`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[daily]', error);
    await ctx.reply('Не удалось выдать награду. Попробуй позже.');
  } finally {
    client.release();
  }
});

bot.command('top', async (ctx) => {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Команда доступна в подключённой группе.');
  const r = await pool.query(
    `SELECT first_name, username, honeycoin FROM group_members
     WHERE chat_id=$1 ORDER BY honeycoin DESC LIMIT 10`,
    [ctx.chat.id]
  );
  if (!r.rowCount) return ctx.reply('Пока нет игроков в рейтинге.');
  const lines = r.rows.map((u, i) => `${i + 1}. ${u.first_name || u.username || 'Игрок'} — ${u.honeycoin} HC`);
  await ctx.reply(`🏆 ТОП HONEYCOIN\n\n${lines.join('\n')}`);
});

bot.command('dice', async (ctx) => {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Игра доступна в подключённой группе.');
  await ctx.replyWithDice('🎲');
});


// --- HONEYBOT V2: economy, progression and mini-games ---
const quizQuestions = [
  { q: 'Сколько сторон у шестиугольника?', a: ['5', '6', '7'], correct: 1 },
  { q: 'Какая планета известна как Красная планета?', a: ['Марс', 'Венера', 'Юпитер'], correct: 0 },
  { q: 'Сколько минут в одном часе?', a: ['30', '60', '100'], correct: 1 },
  { q: 'Как называется детёныш пчелы на стадии до взрослой особи?', a: ['Личинка', 'Щенок', 'Нимфа'], correct: 0 },
  { q: 'Какой океан самый большой?', a: ['Индийский', 'Тихий', 'Атлантический'], correct: 1 }
];
const pendingQuiz = new Map();
const tttGames = new Map();
const gameCooldowns = new Map();
function gameOnCooldown(chatId, userId, command, seconds = 20) {
  const key = `${chatId}:${userId}:${command}`;
  const last = gameCooldowns.get(key) || 0;
  const remaining = seconds - Math.floor((Date.now() - last) / 1000);
  if (remaining > 0) return remaining;
  gameCooldowns.set(key, Date.now());
  return 0;
}

async function inBoundGroup(ctx) {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) {
    await ctx.reply('Эта функция доступна только в подключённой группе HoneyBot.');
    return false;
  }
  return true;
}
async function changeCoins(chatId, userId, amount, type, note) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const updated = await client.query(
      'UPDATE group_members SET honeycoin = honeycoin + $3 WHERE chat_id=$1 AND user_id=$2 AND honeycoin + $3 >= 0 RETURNING honeycoin',
      [chatId, userId, amount]
    );
    if (!updated.rowCount) throw new Error('INSUFFICIENT_OR_MISSING');
    await client.query(
      'INSERT INTO economy_transactions (user_id, amount, transaction_type, note) VALUES ($1,$2,$3,$4)',
      [userId, amount, type, note]
    );
    await client.query('COMMIT');
    return Number(updated.rows[0].honeycoin);
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally { client.release(); }
}
async function awardXP(chatId, userId, xp) {
  await pool.query(
    'UPDATE group_members SET xp=xp+$3 WHERE chat_id=$1 AND user_id=$2',
    [chatId, userId, xp]
  );
}
bot.command('games', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  await ctx.reply('🎮 HONEY ARCADE\n/dice — кубик\n/rps — камень, ножницы, бумага\n/guess — угадай число\n/quiz — викторина\n/duel — вызов участника: rps, dice или guess\n/ttt — крестики-нолики против бота\n/cards — карта дня\n/race — пчелиные гонки\n/treasure — ежедневное сокровище\n\nИгры бесплатные, без ставок.');
});
bot.command('rps', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'rps');
  if (cooldown) return ctx.reply(`Подожди ${cooldown} сек. перед следующей игрой.`);
  const choices = ['камень', 'ножницы', 'бумага'];
  const aliases = { rock: 'камень', stone: 'камень', scissors: 'ножницы', paper: 'бумага' };
  const raw = (ctx.message.text.split(/\s+/)[1] || '').toLowerCase();
  const choice = aliases[raw] || raw;
  if (!choices.includes(choice)) return ctx.reply('Использование: /rps камень | ножницы | бумага');
  const botChoice = choices[Math.floor(Math.random() * choices.length)];
  let result = 'Ничья!';
  if (choice !== botChoice) {
    const win = (choice === 'камень' && botChoice === 'ножницы') ||
      (choice === 'ножницы' && botChoice === 'бумага') ||
      (choice === 'бумага' && botChoice === 'камень');
    result = win ? 'Ты победил! +5 HC и +10 XP' : 'В этот раз победил бот.';
    if (win) {
      await upsertMember(ctx.chat.id, ctx.from);
      await changeCoins(ctx.chat.id, ctx.from.id, 5, 'game_reward', 'RPS win');
      await awardXP(ctx.chat.id, ctx.from.id, 10);
    }
  }
  await ctx.reply(`✊ Твой выбор: ${choice}\n🤖 Выбор бота: ${botChoice}\n\n${result}`);
});
bot.command('guess', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'guess');
  if (cooldown) return ctx.reply(`Подожди ${cooldown} сек. перед следующей попыткой.`);
  const n = Number(ctx.message.text.split(/\s+/)[1]);
  if (!Number.isInteger(n) || n < 1 || n > 5) return ctx.reply('Использование: /guess число (от 1 до 5)');
  const answer = Math.floor(Math.random() * 5) + 1;
  if (n === answer) {
    await upsertMember(ctx.chat.id, ctx.from);
    const balance = await changeCoins(ctx.chat.id, ctx.from.id, 8, 'game_reward', 'Guess win');
    await awardXP(ctx.chat.id, ctx.from.id, 15);
    return ctx.reply(`🎯 Верно! Выпало ${answer}.\nНаграда: 8 HC и 15 XP.\nБаланс: ${balance} HC`);
  }
  await ctx.reply(`Не угадал! Было число ${answer}. Попробуй ещё раз.`);
});
bot.command('quiz', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'quiz');
  if (cooldown) return ctx.reply(`Подожди ${cooldown} сек. перед следующим вопросом.`);
  const q = quizQuestions[Math.floor(Math.random() * quizQuestions.length)];
  const key = `${ctx.chat.id}:${ctx.from.id}`;
  pendingQuiz.set(key, q);
  const rows = q.a.map((answer, i) => [Markup.button.callback(answer, `quiz:${i}:${ctx.from.id}`)]);
  await ctx.reply(`🧠 ВИКТОРИНА\n\n${q.q}`, Markup.inlineKeyboard(rows));
});
bot.action(/^quiz:(\d+):(\d+)$/, async (ctx) => {
  const [, choiceText, ownerText] = ctx.match;
  if (String(ctx.from.id) !== ownerText) return ctx.answerCbQuery('Эта викторина предназначена тому, кто её запустил.', { show_alert: true });
  const key = `${ctx.chat.id}:${ctx.from.id}`;
  const q = pendingQuiz.get(key);
  if (!q) return ctx.answerCbQuery('Вопрос уже завершён. Запусти /quiz снова.');
  pendingQuiz.delete(key);
  await ctx.answerCbQuery();
  if (Number(choiceText) === q.correct) {
    await upsertMember(ctx.chat.id, ctx.from);
    await changeCoins(ctx.chat.id, ctx.from.id, 10, 'game_reward', 'Quiz win');
    await awardXP(ctx.chat.id, ctx.from.id, 20);
    await ctx.editMessageText(`✅ Верно! Награда: 10 HC и 20 XP.`);
  } else {
    await ctx.editMessageText(`❌ Неверно. Правильный ответ: ${q.a[q.correct]}.`);
  }
});

function tttWinner(board) {
  const lines = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
  for (const [a,b,c] of lines) if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
  return board.every(Boolean) ? 'draw' : null;
}
function tttKeyboard(game) {
  const cells = game.board.map((v,i) => Markup.button.callback(v || '·', `ttt:${game.id}:${i}:${game.userId}`));
  return Markup.inlineKeyboard([cells.slice(0,3),cells.slice(3,6),cells.slice(6,9)]);
}
bot.command('ttt', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'ttt', 30);
  if (cooldown) return ctx.reply(`Подожди ${cooldown} сек. перед новой партией.`);
  const id = `${ctx.chat.id}_${ctx.from.id}`;
  const game = { id, chatId: ctx.chat.id, userId: ctx.from.id, board: Array(9).fill(''), turn: 'X' };
  tttGames.set(id, game);
  await ctx.reply('❎ КРЕСТИКИ-НОЛИКИ\nТы играешь за X, бот — за O. Сделай ход:', tttKeyboard(game));
});
bot.action(/^ttt:([^:]+):(\d+):(\d+)$/, async (ctx) => {
  const [, id, cellText, userText] = ctx.match;
  if (String(ctx.from.id) !== userText) return ctx.answerCbQuery('Эта партия принадлежит другому игроку.', { show_alert: true });
  const game = tttGames.get(id);
  if (!game) return ctx.answerCbQuery('Партия завершена. Запусти /ttt снова.');
  const cell = Number(cellText);
  if (!Number.isInteger(cell) || cell < 0 || cell > 8 || game.board[cell] || game.turn !== 'X') return ctx.answerCbQuery('Этот ход недоступен.');
  game.board[cell] = 'X';
  let outcome = tttWinner(game.board);
  if (!outcome) {
    const free = game.board.map((v,i) => v ? -1 : i).filter(i => i >= 0);
    const move = free[Math.floor(Math.random() * free.length)];
    game.board[move] = 'O';
    outcome = tttWinner(game.board);
  }
  await ctx.answerCbQuery();
  if (outcome) {
    tttGames.delete(id);
    if (outcome === 'X') {
      await awardXP(game.chatId, game.userId, 15);
      await ctx.editMessageText('🏆 Ты выиграл! +15 XP.');
    } else if (outcome === 'draw') {
      await awardXP(game.chatId, game.userId, 5);
      await ctx.editMessageText('🤝 Ничья! +5 XP.');
    } else {
      await ctx.editMessageText('🤖 В этот раз победил бот. Попробуй ещё раз: /ttt');
    }
  } else {
    await ctx.editMessageText('❎ КРЕСТИКИ-НОЛИКИ\nТы — X, бот — O. Твой ход:', tttKeyboard(game));
  }
});

bot.command('cards', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'cards', 60);
  if (cooldown) return ctx.reply(`Новая карта будет доступна через ${cooldown} сек.`);
  const suits = ['♠️', '♥️', '♦️', '♣️'];
  const ranks = ['Туз', 'Король', 'Дама', 'Валет', '10', '9', '8', '7'];
  const card = `${ranks[Math.floor(Math.random() * ranks.length)]} ${suits[Math.floor(Math.random() * suits.length)]}`;
  await upsertMember(ctx.chat.id, ctx.from);
  await awardXP(ctx.chat.id, ctx.from.id, 5);
  await ctx.reply(`🃏 Твоя карта дня: ${card}\n+5 XP`);
});
bot.command('race', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const cooldown = gameOnCooldown(ctx.chat.id, ctx.from.id, 'race', 60);
  if (cooldown) return ctx.reply(`Следующая гонка будет доступна через ${cooldown} сек.`);
  const names = ['Пчёлка Базз', 'Шмель Бум', 'Пчела Джет', 'Медовый Спидстер'];
  const winner = names[Math.floor(Math.random() * names.length)];
  await upsertMember(ctx.chat.id, ctx.from);
  await awardXP(ctx.chat.id, ctx.from.id, 5);
  await ctx.reply(`🏁 BEE RACE\n\n🐝 ${names.join('\n🐝 ')}\n\n🏆 Победитель: ${winner}\nЗа участие: +5 XP`);
});
bot.command('treasure', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  await upsertMember(ctx.chat.id, ctx.from);
  const r = await pool.query(
    `UPDATE group_members SET honeycoin=honeycoin+$3, treasure_claimed_at=NOW()
     WHERE chat_id=$1 AND user_id=$2
     AND (treasure_claimed_at IS NULL OR treasure_claimed_at <= NOW()-INTERVAL '24 hours')
     RETURNING honeycoin`,
    [ctx.chat.id, ctx.from.id, 0]
  );
  // Use a guarded transaction for the daily treasure claim.
  if (!r.rowCount) return ctx.reply('🗺️ Сокровище уже найдено за последние 24 часа. Возвращайся завтра.');
  const reward = Math.floor(Math.random() * 16) + 5;
  const balance = await changeCoins(ctx.chat.id, ctx.from.id, reward, 'treasure', 'Daily treasure');
  await awardXP(ctx.chat.id, ctx.from.id, 10);
  await ctx.reply(`🧰 Ты нашёл сокровище!\nНаграда: ${reward} HC и 10 XP.\nБаланс: ${balance} HC`);
});
bot.command('quest', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  await upsertMember(ctx.chat.id, ctx.from);
  const result = await pool.query(
    `UPDATE group_members SET honeycoin=honeycoin+15, xp=xp+25
     WHERE chat_id=$1 AND user_id=$2
       AND message_count >= 10
       AND (quest_claimed_at IS NULL OR quest_claimed_at <= NOW()-INTERVAL '24 hours')
     RETURNING honeycoin`,
    [ctx.chat.id, ctx.from.id]
  );
  if (!result.rowCount) return ctx.reply('📜 Ежедневное задание: напиши 10 сообщений в группе. Награда — 15 HC и 25 XP. Если уже выполнил, награда будет доступна через 24 часа.');
  await pool.query(
    "INSERT INTO economy_transactions (user_id, amount, transaction_type, note) VALUES ($1,15,'quest','Daily activity quest')",
    [ctx.from.id]
  );
  await ctx.reply(`🎉 Задание выполнено! +15 HC и +25 XP.\nБаланс: ${result.rows[0].honeycoin} HC`);
});
bot.command('level', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  await upsertMember(ctx.chat.id, ctx.from);
  const r = await pool.query('SELECT xp, message_count FROM group_members WHERE chat_id=$1 AND user_id=$2', [ctx.chat.id, ctx.from.id]);
  const xp = Number(r.rows[0].xp);
  const level = Math.floor(xp / 100) + 1;
  await ctx.reply(`⭐ ${ctx.from.first_name}\nУровень: ${level}\nОпыт: ${xp} XP\nДо следующего уровня: ${100 - (xp % 100)} XP\nСообщений: ${r.rows[0].message_count}`);
});
bot.command('topxp', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const r = await pool.query('SELECT first_name, username, xp FROM group_members WHERE chat_id=$1 ORDER BY xp DESC LIMIT 10', [ctx.chat.id]);
  if (!r.rowCount) return ctx.reply('Рейтинг пока пуст.');
  await ctx.reply('🏅 ТОП ПО ОПЫТУ\n\n' + r.rows.map((u,i) => `${i+1}. ${u.first_name || u.username || 'Игрок'} — ${u.xp} XP (ур. ${Math.floor(Number(u.xp)/100)+1})`).join('\n'));
});
bot.command('pay', async (ctx) => {
  if (!(await inBoundGroup(ctx))) return;
  const target = repliedUser(ctx);
  const amount = Number(ctx.message.text.split(/\s+/)[1]);
  if (!target || !Number.isSafeInteger(amount) || amount < 1 || amount > 1000000) return ctx.reply('Ответь на сообщение участника: /pay СУММА');
  if (target.id === ctx.from.id) return ctx.reply('Нельзя переводить самому себе.');
  await upsertMember(ctx.chat.id, ctx.from);
  await upsertMember(ctx.chat.id, target);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const debit = await client.query('UPDATE group_members SET honeycoin=honeycoin-$3 WHERE chat_id=$1 AND user_id=$2 AND honeycoin >= $3 RETURNING honeycoin', [ctx.chat.id, ctx.from.id, amount]);
    if (!debit.rowCount) throw new Error('INSUFFICIENT');
    const credit = await client.query('UPDATE group_members SET honeycoin=honeycoin+$3 WHERE chat_id=$1 AND user_id=$2 RETURNING honeycoin', [ctx.chat.id, target.id, amount]);
    await client.query("INSERT INTO economy_transactions (user_id,amount,transaction_type,note) VALUES ($1,$2,'transfer_out',$3),($4,$5,'transfer_in',$6)", [ctx.from.id,-amount,`to ${target.id}`,target.id,amount,`from ${ctx.from.id}`]);
    await client.query('COMMIT');
    await ctx.reply(`💸 Перевод выполнен: ${amount} HC пользователю ${target.first_name}. Твой баланс: ${debit.rows[0].honeycoin} HC`);
  } catch (e) {
    await client.query('ROLLBACK');
    await ctx.reply(e.message === 'INSUFFICIENT' ? 'Недостаточно HC для перевода.' : 'Не удалось выполнить перевод.');
  } finally { client.release(); }
});
async function sendShop(ctx) {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Магазин доступен в подключённой группе.');
  const r=await pool.query('SELECT honeycoin FROM group_members WHERE chat_id=$1 AND user_id=$2',[ctx.chat.id,ctx.from.id]);
  const rows=Object.entries(SHOP_ITEMS).map(([key,item])=>[Markup.button.callback(`${item.icon} ${item.name} · ${item.cost} HC`,`shopbuy:${key}`)]);
  await ctx.reply(`🍯 HONEY MARKET\n━━━━━━━━━━━━━━\nТвой баланс: ${r.rows[0]?.honeycoin??0} HC\nКосметика, титулы и питомцы. Покупки не случайные — ты точно знаешь, что получишь.\n━━━━━━━━━━━━━━`,Markup.inlineKeyboard(rows));
}
bot.command('shop',sendShop);
bot.action(/^shopbuy:([a-z_]+)$/,async(ctx)=>{
  const key=ctx.match[1],item=SHOP_ITEMS[key];
  if(!item)return ctx.answerCbQuery('Товар не найден.',{show_alert:true});
  if(!isGroup(ctx)||!(await ensureBoundGroup(ctx)))return ctx.answerCbQuery('Только в подключённой группе.',{show_alert:true});
  await upsertMember(ctx.chat.id,ctx.from);
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const debit=await client.query('UPDATE group_members SET honeycoin=honeycoin-$3 WHERE chat_id=$1 AND user_id=$2 AND honeycoin >= $3 RETURNING honeycoin',[ctx.chat.id,ctx.from.id,item.cost]);
    if(!debit.rowCount){await client.query('ROLLBACK');return ctx.answerCbQuery('Не хватает HC. Выполняй задания и играй.',{show_alert:true});}
    await client.query('INSERT INTO honey_inventory(chat_id,user_id,item_key,quantity) VALUES($1,$2,$3,1) ON CONFLICT(chat_id,user_id,item_key) DO UPDATE SET quantity=honey_inventory.quantity+1',[ctx.chat.id,ctx.from.id,key]);
    await client.query("INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,$2,'shop_purchase',$3)",[ctx.from.id,-item.cost,key]);
    await client.query('COMMIT');
    await ctx.answerCbQuery('Покупка успешна!');
    await ctx.reply(`✨ Куплено: ${item.icon} ${item.name}\nОстаток: ${debit.rows[0].honeycoin} HC\nНадеть косметику: /equip ${key}`);
  }catch(e){await client.query('ROLLBACK');console.error('[shop]',e);await ctx.answerCbQuery('Ошибка покупки. Повтори позже.',{show_alert:true});}
  finally{client.release();}
});
bot.command('buy',async(ctx)=>{
  if(!(await inBoundGroup(ctx)))return;
  const key=ctx.message.text.split(/\s+/)[1],item=SHOP_ITEMS[key];
  if(!item)return ctx.reply('Выбери товар в /shop или укажи ключ предмета.');
  await upsertMember(ctx.chat.id,ctx.from);
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const debit=await client.query('UPDATE group_members SET honeycoin=honeycoin-$3 WHERE chat_id=$1 AND user_id=$2 AND honeycoin >= $3 RETURNING honeycoin',[ctx.chat.id,ctx.from.id,item.cost]);
    if(!debit.rowCount)throw new Error('INSUFFICIENT');
    await client.query('INSERT INTO honey_inventory(chat_id,user_id,item_key,quantity) VALUES($1,$2,$3,1) ON CONFLICT(chat_id,user_id,item_key) DO UPDATE SET quantity=honey_inventory.quantity+1',[ctx.chat.id,ctx.from.id,key]);
    await client.query("INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,$2,'shop_purchase',$3)",[ctx.from.id,-item.cost,key]);
    await client.query('COMMIT');
    await ctx.reply(`✨ Куплено: ${item.icon} ${item.name}. Остаток: ${debit.rows[0].honeycoin} HC`);
  }catch(e){await client.query('ROLLBACK');await ctx.reply(e.message==='INSUFFICIENT'?'Недостаточно HC.':'Не удалось купить предмет.');}
  finally{client.release();}
});
async function sendInventory(ctx){
  if(!(await inBoundGroup(ctx)))return;
  const r=await pool.query('SELECT item_key,quantity FROM honey_inventory WHERE chat_id=$1 AND user_id=$2 AND quantity>0 ORDER BY item_key',[ctx.chat.id,ctx.from.id]);
  if(!r.rowCount)return ctx.reply('🎒 Инвентарь пуст. Загляни в /shop.');
  const lines=r.rows.map(x=>{const item=SHOP_ITEMS[x.item_key];return `${item?.icon||'📦'} ${item?.name||x.item_key} × ${x.quantity}${item&&item.type!=='collectible'?`\nНадеть: /equip ${x.item_key}`:''}`;});
  await ctx.reply(`🎒 HONEY COLLECTION\n━━━━━━━━━━━━━━\n${lines.join('\n')}\n━━━━━━━━━━━━━━`);
}
bot.command('inventory',sendInventory);
bot.command('collection',sendInventory);
bot.command('equip',async(ctx)=>{
  if(!(await inBoundGroup(ctx)))return;
  const key=ctx.message.text.split(/\s+/)[1],item=SHOP_ITEMS[key];
  if(!item||!['title','pet','frame'].includes(item.type))return ctx.reply('Укажи ключ титула, питомца или рамки из /inventory.');
  const owned=await pool.query('SELECT 1 FROM honey_inventory WHERE chat_id=$1 AND user_id=$2 AND item_key=$3 AND quantity>0',[ctx.chat.id,ctx.from.id,key]);
  if(!owned.rowCount)return ctx.reply('Сначала купи этот предмет в /shop.');
  const col=item.type==='title'?'equipped_title':item.type==='pet'?'equipped_pet':'equipped_frame';
  await pool.query(`UPDATE group_members SET ${col}=$3 WHERE chat_id=$1 AND user_id=$2`,[ctx.chat.id,ctx.from.id,key]);
  await ctx.reply(`✨ Экипировано: ${item.icon} ${item.name}. Проверь /profile.`);
});
bot.command('bowling',async(ctx)=>{if(!(await inBoundGroup(ctx)))return;await ctx.replyWithDice('🎳');});
bot.command('basket',async(ctx)=>{if(!(await inBoundGroup(ctx)))return;await ctx.replyWithDice('🏀');});
bot.command('football',async(ctx)=>{if(!(await inBoundGroup(ctx)))return;await ctx.replyWithDice('⚽');});
bot.command('spin',async(ctx)=>{if(!(await inBoundGroup(ctx)))return;await ctx.reply('🎡 Бросок без ставок и потери HC!');await ctx.replyWithDice('🎯');await upsertMember(ctx.chat.id,ctx.from);await awardXP(ctx.chat.id,ctx.from.id,3);await ctx.reply('✨ +3 XP за активность!');});


// Moderation commands require reply-to-message targets.
bot.command('mute', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (!(await protectModerationTarget(ctx, target))) return;
  if (!(await ensureBotAdmin(ctx, 'can_restrict_members'))) return;
  const args = ctx.message.text.split(/\s+/).slice(1);
  let minutes = Number(args[0]);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) minutes = 10;
  const reason = args.slice(Number.isInteger(Number(args[0])) ? 1 : 0).join(' ').slice(0, 300) || 'Не указана';
  const until_date = Math.floor(Date.now() / 1000) + minutes * 60;
  try {
    await ctx.telegram.restrictChatMember(ctx.chat.id, target.id, {
      permissions: { can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false, can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false, can_add_web_page_previews: false },
      until_date
    });
    await logAction(ctx.from.id, target.id, 'mute', reason);
    await ctx.reply(`🔇 ${target.first_name} ограничен на ${minutes} мин.\nПричина: ${reason}`);
  } catch (e) { await ctx.reply(`Не удалось выдать мут: ${e.description || e.message}`); }
});

bot.command('unmute', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (!(await protectModerationTarget(ctx, target))) return;
  if (!(await ensureBotAdmin(ctx, 'can_restrict_members'))) return;
  try {
    const chatInfo = await ctx.telegram.getChat(ctx.chat.id);
    const defaultPermissions = chatInfo.permissions ?? {
      can_send_messages: true,
      can_send_audios: true,
      can_send_documents: true,
      can_send_photos: true,
      can_send_videos: true,
      can_send_video_notes: true,
      can_send_voice_notes: true,
      can_send_polls: true,
      can_send_other_messages: true,
      can_add_web_page_previews: true
    };
    await ctx.telegram.restrictChatMember(ctx.chat.id, target.id, {
      permissions: defaultPermissions
    });
    await logAction(ctx.from.id, target.id, 'unmute');
    await ctx.reply(`🔊 Ограничения сняты с ${target.first_name}.`);
  } catch (e) { await ctx.reply(`Не удалось снять мут: ${e.description || e.message}`); }
});

bot.command('ban', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (!(await protectModerationTarget(ctx, target))) return;
  if (!(await ensureBotAdmin(ctx, 'can_restrict_members'))) return;
  const reason = ctx.message.text.split(/\s+/).slice(1).join(' ').slice(0, 300) || 'Не указана';
  try {
    await ctx.telegram.banChatMember(ctx.chat.id, target.id);
    await logAction(ctx.from.id, target.id, 'ban', reason);
    await ctx.reply(`⛔ ${target.first_name} заблокирован.\nПричина: ${reason}`);
  } catch (e) { await ctx.reply(`Не удалось заблокировать: ${e.description || e.message}`); }
});

bot.command('unban', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return ctx.reply('Группа не подключена.');
  if (!(await ensureBotAdmin(ctx, 'can_restrict_members'))) return;
  const userId = Number(ctx.message.text.trim().split(/\s+/)[1]);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return ctx.reply('Использование: /unban TELEGRAM_ID');
  }
  try {
    await ctx.telegram.unbanChatMember(ctx.chat.id, userId, { only_if_banned: true });
    await logAction(ctx.from.id, userId, 'unban');
    await ctx.reply(`Пользователь ${userId} разблокирован, если он был заблокирован.`);
  } catch (e) {
    await ctx.reply(`Не удалось разблокировать: ${e.description || e.message}`);
  }
});

bot.command('kick', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (!(await protectModerationTarget(ctx, target))) return;
  if (!(await ensureBotAdmin(ctx, 'can_restrict_members'))) return;
  try {
    await ctx.telegram.banChatMember(ctx.chat.id, target.id);
    await ctx.telegram.unbanChatMember(ctx.chat.id, target.id);
    await logAction(ctx.from.id, target.id, 'kick');
    await ctx.reply(`👢 ${target.first_name} удалён из группы.`);
  } catch (e) { await ctx.reply(`Не удалось удалить: ${e.description || e.message}`); }
});

bot.command('warn', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (!(await protectModerationTarget(ctx, target))) return;
  const reason = ctx.message.text.split(/\s+/).slice(1).join(' ').slice(0, 300) || 'Не указана';
  await pool.query('INSERT INTO warnings (user_id, moderator_id, reason) VALUES ($1,$2,$3)', [target.id, ctx.from.id, reason]);
  await logAction(ctx.from.id, target.id, 'warn', reason);
  const count = await pool.query('SELECT COUNT(*)::int AS n FROM warnings WHERE user_id=$1', [target.id]);
  await ctx.reply(`⚠️ Предупреждение для ${target.first_name}.\nВсего предупреждений: ${count.rows[0].n}\nПричина: ${reason}`);
});

bot.command('warns', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  const r = await pool.query('SELECT reason, created_at FROM warnings WHERE user_id=$1 ORDER BY id DESC LIMIT 10', [target.id]);
  if (!r.rowCount) return ctx.reply('У участника нет предупреждений.');
  await ctx.reply(`⚠️ Предупреждения ${target.first_name}:\n` + r.rows.map((w, i) => `${i + 1}. ${w.reason} (${new Date(w.created_at).toLocaleDateString('ru-RU')})`).join('\n'));
});

bot.command('clearwarns', async (ctx) => {
  if (!(await requireModerator(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  await pool.query('DELETE FROM warnings WHERE user_id=$1', [target.id]);
  await logAction(ctx.from.id, target.id, 'clearwarns');
  await ctx.reply(`Предупреждения ${target.first_name} очищены.`);
});

bot.command('mod_add', async (ctx) => {
  if (!(await requireGroupOwner(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (isProjectOwner(target.id)) return ctx.reply('Этот аккаунт уже имеет глобальную роль и не может быть назначен модератором.');
  const targetMember = await ctx.telegram.getChatMember(ctx.chat.id, target.id).catch(() => null);
  if (!targetMember || ['creator', 'administrator'].includes(targetMember.status)) {
    return ctx.reply('Назначать модератора HoneyBot можно только среди обычных участников группы.');
  }
  await pool.query(
    'INSERT INTO moderators (user_id, added_by) VALUES ($1,$2) ON CONFLICT (user_id) DO NOTHING',
    [target.id, ctx.from.id]
  );
  await ctx.reply(`🛡️ ${target.first_name} добавлен в модераторы HoneyBot.`);
});

bot.command('mod_remove', async (ctx) => {
  if (!(await requireGroupOwner(ctx))) return;
  const target = await requireReplyTarget(ctx); if (!target) return;
  if (isProjectOwner(target.id)) return ctx.reply('Нельзя изменять глобальные роли владельца и подвладельца.');
  await pool.query('DELETE FROM moderators WHERE user_id=$1', [target.id]);
  await ctx.reply(`Модераторские права HoneyBot сняты с ${target.first_name}.`);
});

bot.on('new_chat_members', async (ctx) => {
  if (!isGroup(ctx) || !(await ensureBoundGroup(ctx))) return;
  for (const member of ctx.message.new_chat_members) {
    await upsertMember(ctx.chat.id, member);
    if (!member.is_bot) {
      await ctx.reply(`🍯 Добро пожаловать, ${member.first_name}! Напиши /help, чтобы узнать возможности HoneyBot.`);
    }
  }
});

bot.on('my_chat_member', async (ctx) => {
  const update = ctx.update.my_chat_member;
  const chat = update.chat;
  if (!['group', 'supergroup'].includes(chat.type)) return;

  const newStatus = update.new_chat_member.status;
  if (['member', 'administrator'].includes(newStatus)) {
    try {
      const admins = await ctx.telegram.getChatAdministrators(chat.id);
      const creator = admins.find(a => a.status === 'creator');
      const result = await bindGroup(chat.id, chat.title || 'Telegram group', creator?.user.id ?? null);
      if (!result.bound) {
        await ctx.telegram.sendMessage(chat.id, 'HoneyBot уже подключён к другой группе. Этот экземпляр настроен для одной группы.');
        await ctx.telegram.leaveChat(chat.id);
        return;
      }
      if (result.newlyBound) {
        await ctx.telegram.sendMessage(
          chat.id,
          '🍯 HONEYBOT ПОДКЛЮЧЁН!\n\nЯ помощник вашей группы: модерация, статистика, Honeycoin и мини-игры.\n\nНапиши /help для списка команд и /panel для меню.\n\nДля модерации выдайте мне права администратора с разрешением блокировать участников.'
        );
      }
    } catch (error) {
      console.error('[group connect]', error);
      try { await ctx.telegram.sendMessage(chat.id, 'Не удалось полностью подключиться. Проверьте мои права администратора и попробуйте добавить меня снова.'); } catch {}
    }
  } else if (['left', 'kicked'].includes(newStatus)) {
    await pool.query('UPDATE bot_group SET active=FALSE, updated_at=NOW() WHERE singleton_id=1 AND chat_id=$1', [chat.id]);
  }
});

bot.catch((error, ctx) => {
  console.error('[telegram update error]', error?.description || error?.message || error);
});

export default bot;
