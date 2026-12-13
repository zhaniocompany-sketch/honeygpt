import { Markup } from 'telegraf';
import { pool, upsertMember } from './db.js';

const REWARD = 500;
const cooldowns = new Map();

function keyboard(id, type) {
  if (type === 'rps') {
    return Markup.inlineKeyboard([[
      Markup.button.callback('✊ Камень', `duelmove:${id}:rock`),
      Markup.button.callback('✌️ Ножницы', `duelmove:${id}:scissors`),
      Markup.button.callback('✋ Бумага', `duelmove:${id}:paper`)
    ]]);
  }
  if (type === 'guess') {
    return Markup.inlineKeyboard([[1,2,3,4,5].map(n =>
      Markup.button.callback(String(n), `duelmove:${id}:${n}`)
    )]);
  }
  return Markup.inlineKeyboard([[Markup.button.callback('🎲 Бросить кубик', `duelmove:${id}:roll`)]]);
}

async function finish(ctx, id, winnerId, text) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const q = await client.query('SELECT * FROM honey_duels WHERE id=$1 FOR UPDATE', [id]);
    const game = q.rows[0];
    if (!game || game.status !== 'active') {
      await client.query('ROLLBACK');
      return false;
    }
    if (winnerId) {
      await client.query(
        'UPDATE group_members SET honeycoin=honeycoin+$3 WHERE chat_id=$1 AND user_id=$2',
        [game.chat_id, winnerId, REWARD]
      );
      await client.query(
        "INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,$2,'pvp_reward',$3)",
        [winnerId, REWARD, `PvP ${game.game_type} win`]
      );
    } else {
      for (const uid of [game.challenger_id, game.opponent_id]) {
        await client.query('UPDATE group_members SET honeycoin=honeycoin+100 WHERE chat_id=$1 AND user_id=$2', [game.chat_id, uid]);
        await client.query("INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,100,'pvp_draw','PvP draw')", [uid]);
      }
    }
    await client.query("UPDATE honey_duels SET status='finished', winner_id=$2, finished_at=NOW() WHERE id=$1", [id, winnerId]);
    await client.query('COMMIT');
    await ctx.telegram.sendMessage(game.chat_id, text);
    return true;
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[pvp finish]', e);
    return false;
  } finally {
    client.release();
  }
}

export function registerDuelGames(bot) {
  bot.command('duel', async ctx => {
    if (!['group','supergroup'].includes(ctx.chat?.type)) return ctx.reply('Игры доступны только в группе.');
    const bound = await pool.query('SELECT 1 FROM bot_group WHERE singleton_id=1 AND active=TRUE AND chat_id=$1',[ctx.chat.id]);
    if (!bound.rowCount) return ctx.reply('Эта группа не подключена к HoneyBot.');
    const target = ctx.message.reply_to_message?.from;
    if (!target || target.is_bot || target.id===ctx.from.id) {
      return ctx.reply('Ответь на сообщение участника командой: /duel rps, /duel dice или /duel guess.');
    }
    const type = (ctx.message.text.split(/\\s+/)[1] || '').toLowerCase();
    if (!['rps','dice','guess'].includes(type)) return ctx.reply('Режимы: rps, dice, guess. Пример: ответь на сообщение участника: /duel rps');
    const key = `${ctx.chat.id}:${ctx.from.id}`;
    const now = Date.now();
    if (now-(cooldowns.get(key)||0)<30000) return ctx.reply('⏳ Подожди 30 секунд перед новым вызовом.');
    cooldowns.set(key,now);
    await upsertMember(ctx.chat.id,ctx.from);
    await upsertMember(ctx.chat.id,target);
    const r=await pool.query(
      "INSERT INTO honey_duels(chat_id,game_type,challenger_id,opponent_id,status) VALUES($1,$2,$3,$4,'pending') RETURNING id",
      [ctx.chat.id,type,ctx.from.id,target.id]
    );
    const id=r.rows[0].id;
    await ctx.reply(
      `🎮 ВЫЗОВ НА ДУЭЛЬ\n\n${ctx.from.first_name} вызывает ${target.first_name}!\nРежим: ${type.toUpperCase()}\n\nСтавок нет: проигравший не теряет HC. Победитель получает +${REWARD} HC от HoneyBot. Ничья: каждому +100 HC.`,
      Markup.inlineKeyboard([[
        Markup.button.callback('✅ Принять',`duelaccept:${id}`),
        Markup.button.callback('❌ Отклонить',`dueldecline:${id}`)
      ]])
    );
  });

  bot.action(/^dueldecline:(\\d+)$/, async ctx => {
    const id=ctx.match[1];
    const r=await pool.query("UPDATE honey_duels SET status='cancelled' WHERE id=$1 AND status='pending' AND opponent_id=$2 RETURNING id",[id,ctx.from.id]);
    await ctx.answerCbQuery(r.rowCount?'Вызов отклонён.':'Этот вызов уже недоступен.');
    if(r.rowCount) await ctx.editMessageText('❌ Вызов отклонён.');
  });

  bot.action(/^duelaccept:(\\d+)$/, async ctx => {
    const id=ctx.match[1];
    const client=await pool.connect();
    try {
      await client.query('BEGIN');
      const r=await client.query('SELECT * FROM honey_duels WHERE id=$1 FOR UPDATE',[id]);
      const g=r.rows[0];
      if(!g || g.status!=='pending' || String(g.opponent_id)!==String(ctx.from.id)) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Этот вызов уже недоступен.',{show_alert:true});
      }
      await client.query("UPDATE honey_duels SET status='active', started_at=NOW(), moves='{}'::jsonb WHERE id=$1",[id]);
      await client.query('COMMIT');
      await ctx.answerCbQuery('Дуэль началась!');
      await ctx.editMessageText(`⚔️ ДУЭЛЬ НАЧАЛАСЬ\nРежим: ${g.game_type.toUpperCase()}\nОба игрока, сделайте ход кнопкой ниже.\n\nПобедитель получает ${REWARD} HC от HoneyBot.`, keyboard(id,g.game_type));
    } catch(e) {
      await client.query('ROLLBACK');
      console.error('[pvp accept]',e);
      await ctx.answerCbQuery('Не удалось начать дуэль.',{show_alert:true});
    } finally { client.release(); }
  });

  bot.action(/^duelmove:(\\d+):([a-z]+|[1-5])$/, async ctx => {
    const id=ctx.match[1], choice=ctx.match[2];
    const client=await pool.connect();
    let outcome=null, finalText='';
    try {
      await client.query('BEGIN');
      const r=await client.query('SELECT * FROM honey_duels WHERE id=$1 FOR UPDATE',[id]);
      const g=r.rows[0];
      if(!g || g.status!=='active' || ![String(g.challenger_id),String(g.opponent_id)].includes(String(ctx.from.id))) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Ход недоступен.');
      }
      const moves={...(g.moves||{})};
      const uid=String(ctx.from.id);
      if(moves[uid]) {
        await client.query('ROLLBACK');
        return ctx.answerCbQuery('Ты уже сделал ход.');
      }
      if(g.game_type==='rps' && !['rock','scissors','paper'].includes(choice)) {
        await client.query('ROLLBACK'); return ctx.answerCbQuery('Недопустимый ход.');
      }
      if(g.game_type==='dice' && choice!=='roll') {
        await client.query('ROLLBACK'); return ctx.answerCbQuery('Недопустимый ход.');
      }
      moves[uid]=g.game_type==='dice'?String(Math.floor(Math.random()*6)+1):choice;
      if(Object.keys(moves).length<2) {
        await client.query('UPDATE honey_duels SET moves=$2::jsonb WHERE id=$1',[id,JSON.stringify(moves)]);
        await client.query('COMMIT');
        await ctx.answerCbQuery('Ход принят!');
        return;
      }
      const a=String(g.challenger_id), b=String(g.opponent_id);
      let winner=null, details='';
      if(g.game_type==='rps') {
        const x=moves[a], y=moves[b];
        const wins={rock:'scissors',scissors:'paper',paper:'rock'};
        winner=x===y?null:wins[x]===y?Number(a):Number(b);
        details=`Игрок 1: ${x}\nИгрок 2: ${y}`;
      } else if(g.game_type==='dice') {
        const x=Number(moves[a]), y=Number(moves[b]);
        winner=x===y?null:x>y?Number(a):Number(b);
        details=`Игрок 1: ${x}\nИгрок 2: ${y}`;
      } else {
        const target=Math.floor(Math.random()*5)+1;
        const x=Number(moves[a]), y=Number(moves[b]);
        winner=Math.abs(x-target)===Math.abs(y-target)?null:Math.abs(x-target)<Math.abs(y-target)?Number(a):Number(b);
        details=`Загаданное число: ${target}\nИгрок 1 выбрал: ${x}\nИгрок 2 выбрал: ${y}`;
      }
      await client.query("UPDATE honey_duels SET moves=$2::jsonb,status='finished',winner_id=$3,finished_at=NOW() WHERE id=$1",[id,JSON.stringify(moves),winner]);
      if(winner) {
        await client.query('UPDATE group_members SET honeycoin=honeycoin+$3 WHERE chat_id=$1 AND user_id=$2',[g.chat_id,winner,REWARD]);
        await client.query("INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,$2,'pvp_reward',$3)",[winner,REWARD,`PvP ${g.game_type} win`]);
      } else {
        for(const u of [g.challenger_id,g.opponent_id]) {
          await client.query('UPDATE group_members SET honeycoin=honeycoin+100 WHERE chat_id=$1 AND user_id=$2',[g.chat_id,u]);
          await client.query("INSERT INTO economy_transactions(user_id,amount,transaction_type,note) VALUES($1,100,'pvp_draw','PvP draw')",[u]);
        }
      }
      await client.query('COMMIT');
      outcome=winner;
      const winName=winner? (winner===Number(g.challenger_id)?'Игрок 1':'Игрок 2') : null;
      finalText=`🏁 ДУЭЛЬ ЗАВЕРШЕНА\n${details}\n\n${winner?`🏆 Победитель: ${winName}! +${REWARD} HC от HoneyBot.`:'🤝 Ничья! Оба игрока получают по 100 HC.'}`;
    } catch(e) {
      await client.query('ROLLBACK');
      console.error('[pvp move]',e);
      return ctx.answerCbQuery('Ошибка хода. Попробуй ещё раз.');
    } finally { client.release(); }
    await ctx.answerCbQuery('Результат готов!');
    if(finalText) await ctx.editMessageText(finalText);
  });
}
