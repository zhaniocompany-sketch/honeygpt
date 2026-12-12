# HoneyBot v3.0

Telegram group bot built with Node.js, Telegraf and PostgreSQL. It binds to one group (the first group it joins) and stores member progression and economy in PostgreSQL.

## V3 additions
- Interactive inline-keyboard Honey Market.
- Coin sinks: profile titles, companion pets, profile frames and collectibles.
- Equip cosmetics with `/equip ITEM_KEY`; view them in `/profile`.
- Expanded profile with XP progress bar, level, HC, message count and daily streak.
- Panel shortcuts for shop, inventory and profile.
- Telegram-native animated dice for bowling, basketball, football and darts-style spin.

## Existing features
- Moderation: mute, unmute, ban, unban, kick, warnings and HoneyBot moderators.
- Group statistics, HoneyCoin, daily rewards, activity quests, transfers and rankings.
- XP, levels and mini-games: dice, RPS, number guess, quiz, tic-tac-toe, cards, bee race and daily treasure.

## Commands
`/start` `/help` `/panel` `/id` `/stats`
`/profile` `/balance` `/daily` `/top` `/topxp` `/level`
`/shop` `/buy ITEM_KEY` `/inventory` `/collection` `/equip ITEM_KEY` `/pay AMOUNT` (reply to a member)
`/games` `/dice` `/rps rock|paper|scissors` `/guess 1-5` `/quiz` `/ttt` `/cards` `/race` `/treasure` `/bowling` `/basket` `/football` `/spin`
Moderation: `/mute` `/unmute` `/ban` `/unban TELEGRAM_ID` `/kick` `/warn` `/warns` `/clearwarns` `/mod_add` `/mod_remove` (reply-based where applicable).

## Environment
`BOT_TOKEN`, `OWNER_ID`, `CO_OWNER_ID`, `DATABASE_URL`, `DATABASE_SSL` (false for Render internal PostgreSQL).

## Deployment
Deploy with the existing Render Blueprint. V3 uses additive PostgreSQL migrations (`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) and does not require deleting or recreating the current database. Keep the current Render PostgreSQL service and environment variables.

## Animation note
Telegram bots can trigger Telegram's native dice/football/basketball/bowling animations. Inline keyboards, emoji and XP progress bars provide the other visual polish; arbitrary animated transitions inside plain Telegram messages are not supported by the Bot API.
