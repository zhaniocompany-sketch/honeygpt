import 'dotenv/config';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function positiveInteger(name) {
  const value = Number(required(name));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer Telegram user ID`);
  }
  return value;
}

export const config = {
  botToken: required('BOT_TOKEN'),
  databaseUrl: required('DATABASE_URL'),
  ownerId: positiveInteger('OWNER_ID'),
  coOwnerId: positiveInteger('CO_OWNER_ID'),
  databaseSsl: (process.env.DATABASE_SSL ?? 'false').toLowerCase() === 'true',
  hfToken: process.env.HF_TOKEN?.trim() || '',
  hfModel: process.env.HF_MODEL?.trim() || 'deepseek-ai/DeepSeek-V4.1-Flash:cheapest'
};

if (config.ownerId === config.coOwnerId) {
  throw new Error('OWNER_ID and CO_OWNER_ID must be different');
}
