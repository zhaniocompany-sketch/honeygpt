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

  // Any OpenAI-compatible chat-completions provider can be configured here.
  // The old HF_* variables remain supported for backwards compatibility.
  aiBaseUrl: process.env.AI_BASE_URL?.trim() || 'https://router.huggingface.co/v1',
  aiApiKey: process.env.AI_API_KEY?.trim() || process.env.HF_TOKEN?.trim() || '',
  aiModel: process.env.AI_MODEL?.trim() || process.env.HF_MODEL?.trim() || 'deepseek-ai/DeepSeek-V4.1-Flash:cheapest',
  aiRequiresKey: (process.env.AI_REQUIRES_KEY ?? 'true').toLowerCase() !== 'false'
};

if (config.ownerId === config.coOwnerId) {
  throw new Error('OWNER_ID and CO_OWNER_ID must be different');
}
