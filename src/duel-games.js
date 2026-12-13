import { Markup } from 'telegraf';
import { pool, upsertMember } from './db.js';

const WIN_REWARD = 500;
const MODES = ['rps', 'dice', 'guess'];
const cooldowns = new Map();

function gameKeyboard(id, mode) {
  if (mode === 'rps') return Markup.inlineKeyboard([[
    Markup.button.callback('✊ Камень', `pvp_move:${id}:rock`),
    Markup.button.callback('✌️ Ножницы', `pvp_move:${id}:scissors`),
    Markup.button.callback('✋ Бумага', `pvp_move:${id}:paper`)
  ]]);
  if (mode === 'guess') return Markup.inlineKeyboard([[[1,2,3,4,5].map(n =>
    Markup.button.callback(String(n), `pvp_move:${id}:${n}`)
  )]]);
  return Markup.inlineKeyboard([[Markup.button.callback('🎲 Бросить кубик', `pvp_move:${id}:roll`)]]);
}

export function registerDuelGames(bot) {
  for (const mode of MODES) {
    bot.command(mode, async ctx => {
      if (!['group','supergroup'].includes(ctx.chat?.type)) return ctx.reply('PvP-игры доступны только в группе.');
      const bound = await pool.query('SELECT 1 FROM bot_group WHERE singleton_id=1 AND active=TRUE AND chat_id=$1', [ctx.chat.id]);
      if (!bound.rowCount) return ctx.reply('Эта группа не подключена к HoneyBot.');
      const target = ctx.message.reply_to_message?.from;
      if (!target || target.is_bot || target.id === ctx.from.id) {
        return ctx.reply(`Ответь на сообщение участника командой /${mode}. Например: ответ на сообщение → /${mode}`);
      }
      const key = `${ctx.chat.id}:${ctx.from.id}:${mode}`;
      const now = Date.now();
      if (now - (cooldowns.get(key) || 0) < 15000) return ctx.reply('⏳ Подожди 15 секунд перед следующим вызовом.');
      cooldowns.set(key, now);
      await upsertMember(ctx.chat.id, ctx.from);
      await upsertMember(ctx.chat.id, target);
      const result = await pool.query(
        "INSERT INTO honey_duels(chat_id,game_type,challenger_id,opponent_id,status) VALUES($1,$2,$3,$4,'pending') RETURNING id",
        [ctx.chat.id, mode, ctx.from.id, target.id]
      );
      const id = result.rows[0].id;
      await ctx.reply(
        `🎮 ПРИГЛАШЕНИЕ В PvP\n\n${ctx.from.first_name} вызывает ${target.first_name}!\nРежим: ${mode.toUpperCase()}\n\nВызов должен принять сам участник. Ставок и списания HC нет. Победитель получает ${WIN_REWARD} HC от HoneyBot.`,
        Markup.inlineKeyboard([[
          Markup.button.callback('✅ Принять', `pvp_accept:${id}`),
          Markup.button.callback('❌ Отклонить', `pvp_decline:${id}`)
        ]])
      );
    });
  }

  bot.action(/^pvp_decline:(\d+)$/, async ctx => {
    const id = ctx.match[1];
    const result = await pool.query(
      "UPDATE honey_duels SET status='cancelled' WHERE id=$1 AND status='pending' AND opponent_id=$2 RETURNING id",
      [id, ctx.from.id]
    );
    await ctx.answerCbQuery(result.rowCount ? 'Вызов отклонён.' : 'Этот вызов уже недоступен.');
    if (result.rowCount) await ctx.editMessageText('❌ Участник отклонил приглашение.');
  });

  bot.action(/^pvp_accept:(\d+)$/, async ctx => {
    const id = ctx.match[1];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM honey_duels WHERE id=$1 FOR UPDATE', [id]);
      const game = result.rows[0];
      if (!game || game.status !== 'pending' || String(game.opponent_id) !== String(ctx.from.id)) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Этот вызов уже недоступен.', { show_alert: true });
      }
      await client.query("UPDATE honey_duels SET status='active',started_at=NOW(),moves='{}'::jsonb WHERE id=$1", [id]);
      await client.query('COMMIT');
      await ctx.answerCbQuery('Матч начался!');
      await ctx.editMessageText(
        `⚔️ PvP-МАТЧ НАЧАЛСЯ\nРежим: ${game.game_type.toUpperCase()}\nОба игрока выбирают ход кнопкой.\nПобедитель получит ${WIN_REWARD} HC от HoneyBot.`,
        gameKeyboard(id, game.game_type)
      );
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[pvp accept]', error);
      await ctx.answerCbQuery('Не удалось начать матч.');
    } finally {
      client.release();
    }
  });

  bot.action(/^pvp_move:(\d+):([a-z]+|[1-5])$/, async ctx => {
    const id = ctx.match[1];
    const choice = ctx.match[2];
    const client = await pool.connect();
    let finalText = '';
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT * FROM honey_duels WHERE id=$1 FOR UPDATE', [id]);
      const game = result.rows[0];
      if (!game || game.status !== 'active' ||
          ![String(game.challenger_id), String(game.opponent_id)].includes(String(ctx.from.id))) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Ход недоступен.');
      }
      const moves = { ...(game.moves || {}) };
      const uid = String(ctx.from.id);
      if (moves[uid]) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Ты уже сделал ход.');
      }
      if (game.game_type === 'rps' && !['rock','scissors','paper'].includes(choice)) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Недопустимый ход.');
      }
      if (game.game_type === 'dice' && choice !== 'roll') {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Недопустимый ход.');
      }
      moves[uid] = game.game_type === 'dice' ? String(Math.floor(Math.random() * 6) + 1) : choice;
      if (Object.keys(moves).length < 2) {
        await client.query('UPDATE honey_duels SET moves=$2::jsonb WHERE id=$1', [id, JSON.stringify(moves)]);
        await client.query('COMMIT');
        return ctx.answerCbQuery('Ход принят. Ждём второго игрока.');
      }

      const a = String(game.challenger_id);
      const b = String(game.opponent_id);
      let winner = null;
      let details = '';
      if (game.game_type === 'rps') {
        const beats = { rock: 'scissors', scissors: 'paper', paper: 'rock' };
        winner = moves[a] === moves[b] ? null : beats[moves[a]] === moves[b] ? Number(a) : Number(b);
        details = `Игрок 1: ${moves[a]}\nИгрок 2: ${moves[b]}`;
      } else if (game.game_type === 'dice') {
        const x = Number(moves[a]), y = Number(moves[b]);
        winner = x === y ? null : x > y ? Number(a) : Number(b);
        details = `Игрок 1 выбросил: ${x}\nИгрок 2 выбросил: ${y}`;
      } else {
        const target = Math.floor(Math.random() * 5) + 1;
        const x = Number(moves[a]), y = Number(moves[b]);
        winner = Math.abs(x-target) === Math.abs(y-target) ? null :
          Math.abs(x-target) < Math.abs(y-target) ? Number(a) : Number(b);
        details = `Загаданное число: ${target}\nИгрок 1 выбрал: ${x}\nИгрок 2 выбрал: ${y}`;
      }

      await client.query(
        "UPDATE honey_duels SET moves=$2::jsonb,status='finished',winner_id=$3,finished_at=NOW() WHERE id=$1",
        [id, JSON.stringify(moves), winner]
      );
      if (winner) {
        await client.query('UPDATE group_members SET honeycoin=honeycoin+$3 WHERE chat_id=$1 AND user_id=$2', [game.chat_id, winner, WIN_REWARD]);
        await client.query(
          "INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,$2,'pvp_reward',$3)",
          [winner, WIN_REWARD, `PvP ${game.game_type} win`]
        );
        const winnerName = winner === Number(game.challenger_id) ? 'Игрок 1' : 'Игрок 2';
        finalText = `🏁 МАТЧ ЗАВЕРШЁН\n${details}\n\n🏆 ${winnerName} победил! Награда: +${WIN_REWARD} HC от HoneyBot.`;
      } else {
        finalText = `🤝 НИЧЬЯ\n${details}\n\nНикто не проиграл HC. Можно сыграть ещё раз!`;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('[pvp move]', error);
      return ctx.answerCbQuery('Ошибка хода. Попробуй ещё раз.');
    } finally {
      client.release();
    }
    await ctx.answerCbQuery('Результат готов!');
    if (finalText) await ctx.editMessageText(finalText);
  });
}
