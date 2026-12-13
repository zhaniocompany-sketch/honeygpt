import pg from 'pg';
import { config } from './config.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl ? { rejectUnauthorized: false } : false,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

pool.on('error', (error) => {
  console.error('[database] idle client error:', error.message);
});

export async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bot_group (
      singleton_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
      chat_id BIGINT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      creator_id BIGINT,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS group_members (
      chat_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      username TEXT,
      first_name TEXT,
      message_count BIGINT NOT NULL DEFAULT 0,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      honeycoin BIGINT NOT NULL DEFAULT 0 CHECK (honeycoin >= 0),
      xp BIGINT NOT NULL DEFAULT 0,
      daily_claimed_at TIMESTAMPTZ,
      quest_claimed_at TIMESTAMPTZ,
      treasure_claimed_at TIMESTAMPTZ,
      PRIMARY KEY (chat_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS moderators (
      user_id BIGINT PRIMARY KEY,
      added_by BIGINT NOT NULL,
      added_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS warnings (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      moderator_id BIGINT NOT NULL,
      reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS moderation_logs (
      id BIGSERIAL PRIMARY KEY,
      actor_id BIGINT NOT NULL,
      target_id BIGINT,
      action TEXT NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS economy_transactions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      amount BIGINT NOT NULL,
      transaction_type TEXT NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS xp BIGINT NOT NULL DEFAULT 0;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS quest_claimed_at TIMESTAMPTZ;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS treasure_claimed_at TIMESTAMPTZ;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS equipped_title TEXT;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS equipped_pet TEXT;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS equipped_frame TEXT;
    ALTER TABLE group_members ADD COLUMN IF NOT EXISTS daily_streak INTEGER NOT NULL DEFAULT 0;

    CREATE TABLE IF NOT EXISTS honey_inventory (
      chat_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      item_key TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
      PRIMARY KEY (chat_id, user_id, item_key)
    );

    CREATE TABLE IF NOT EXISTS honey_achievements (
      chat_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      achievement_key TEXT NOT NULL,
      unlocked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (chat_id, user_id, achievement_key)
    );

    CREATE TABLE IF NOT EXISTS honey_game_stats (
      chat_id BIGINT NOT NULL,
      user_id BIGINT NOT NULL,
      games_played INTEGER NOT NULL DEFAULT 0,
      games_won INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_members_activity
      ON group_members (chat_id, message_count DESC);
    CREATE INDEX IF NOT EXISTS idx_warnings_user ON warnings (user_id);
    CREATE INDEX IF NOT EXISTS idx_modlogs_created ON moderation_logs (created_at DESC);


    CREATE TABLE IF NOT EXISTS honey_duels (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      game_type TEXT NOT NULL CHECK (game_type IN ('rps','dice','guess')),
      challenger_id BIGINT NOT NULL,
      opponent_id BIGINT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','active','finished','cancelled')),
      moves JSONB NOT NULL DEFAULT '{}'::jsonb,
      winner_id BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS idx_honey_duels_status ON honey_duels(chat_id,status);

    CREATE TABLE IF NOT EXISTS honey_star_events (
      id BIGSERIAL PRIMARY KEY,
      chat_id BIGINT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'finished', 'cancelled')),
      duration_seconds INTEGER NOT NULL CHECK (duration_seconds BETWEEN 60 AND 86400),
      ends_at TIMESTAMPTZ,
      ranking JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS status_message_id BIGINT;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS scheduled_end_at TIMESTAMPTZ;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS final_minute_notified_at TIMESTAMPTZ;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS prize_text TEXT;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS is_infinity BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS is_free BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS safe_mode BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE honey_star_events ADD COLUMN IF NOT EXISTS last_status_at TIMESTAMPTZ;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_star_event
      ON honey_star_events (chat_id) WHERE status IN ('pending', 'active');
    CREATE TABLE IF NOT EXISTS honey_star_event_messages (
      chat_id BIGINT NOT NULL,
      message_id BIGINT NOT NULL,
      event_id BIGINT NOT NULL REFERENCES honey_star_events(id) ON DELETE CASCADE,
      PRIMARY KEY (chat_id, message_id)
    );
  `);
}

export async function getBoundGroup() {
  const result = await pool.query(
    'SELECT * FROM bot_group WHERE singleton_id = 1 AND active = TRUE'
  );
  return result.rows[0] ?? null;
}

export async function bindGroup(chatId, title, creatorId) {
  // Atomic first-bind: the singleton constraint prevents concurrent group switches.
  const inserted = await pool.query(`
    INSERT INTO bot_group (singleton_id, chat_id, title, creator_id, active)
    VALUES (1, $1, $2, $3, TRUE)
    ON CONFLICT (singleton_id) DO NOTHING
    RETURNING chat_id
  `, [chatId, title, creatorId]);

  if (inserted.rowCount) {
    return { bound: true, newlyBound: true };
  }

  // Only the same original group may reactivate the bot after it is re-added.
  const reactivated = await pool.query(`
    UPDATE bot_group
    SET title = $2,
        creator_id = COALESCE($3, creator_id),
        active = TRUE,
        updated_at = NOW()
    WHERE singleton_id = 1 AND chat_id = $1 AND active = FALSE
    RETURNING chat_id
  `, [chatId, title, creatorId]);

  if (reactivated.rowCount) {
    return { bound: true, newlyBound: true };
  }

  const existing = await pool.query(
    'SELECT chat_id, active FROM bot_group WHERE singleton_id = 1'
  );
  const row = existing.rows[0];

  if (!row || String(row.chat_id) !== String(chatId) || !row.active) {
    return { bound: false, existingChatId: row ? String(row.chat_id) : null };
  }

  await pool.query(`
    UPDATE bot_group
    SET title = $2,
        creator_id = COALESCE($3, creator_id),
        updated_at = NOW()
    WHERE singleton_id = 1 AND chat_id = $1
  `, [chatId, title, creatorId]);

  return { bound: true, newlyBound: false };
}

export async function upsertMember(chatId, user) {
  if (!user || user.is_bot) return;
  await pool.query(`
    INSERT INTO group_members (chat_id, user_id, username, first_name)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (chat_id, user_id) DO UPDATE SET
      username = EXCLUDED.username,
      first_name = EXCLUDED.first_name,
      last_seen_at = NOW()
  `, [chatId, user.id, user.username ?? null, user.first_name ?? null]);
}

export async function recordMessage(chatId, user) {
  if (!user || user.is_bot) return;
  await pool.query(`
    INSERT INTO group_members
      (chat_id, user_id, username, first_name, message_count, xp, last_seen_at)
    VALUES ($1, $2, $3, $4, 1, 1, NOW())
    ON CONFLICT (chat_id, user_id) DO UPDATE SET
      username = EXCLUDED.username,
      first_name = EXCLUDED.first_name,
      message_count = group_members.message_count + 1,
      xp = group_members.xp + 1,
      last_seen_at = NOW()
  `, [chatId, user.id, user.username ?? null, user.first_name ?? null]);
}
