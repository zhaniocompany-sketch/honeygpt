import { config } from './config.js';

const MAX_HISTORY_MESSAGES = 10;
const COOLDOWN_MS = 6000;
const REQUEST_TIMEOUT_MS = 45000;
const histories = new Map();
const lastRequests = new Map();

const SYSTEM_PROMPT = `Ты — Хоней, виртуальная помощница HoneyBot.
Характер: милая, энергичная, немного цундере, с лёгкой аниме-манерой речи. Иногда можешь смущаться и слегка ворчать, но оставайся доброжелательной, уважительной и полезной.
Пиши естественно на русском языке, обычно коротко и по делу. Можно изредка использовать 🍯, 🐝, ✨, но не перегружай ответы эмодзи.
Ты — ИИ-персонаж, не притворяйся реальным человеком. Не флиртуй и не создавай романтическую или сексуальную атмосферу.
Не унижай участников, не разжигай травлю и не раскрывай личные данные. Если запрос опасный или неподходящий, спокойно откажись и предложи безопасную альтернативу.
Не выдумывай факты. Если не знаешь ответа — честно скажи об этом.`;

function keyFor(chatId, userId) {
  return `${chatId}:${userId}`;
}

function pruneMaps() {
  if (histories.size > 500) {
    const oldest = histories.keys().next().value;
    if (oldest !== undefined) histories.delete(oldest);
  }
  if (lastRequests.size > 1000) {
    const cutoff = Date.now() - 60_000;
    for (const [key, timestamp] of lastRequests) {
      if (timestamp < cutoff) lastRequests.delete(key);
    }
  }
}

function getChatCompletionsUrl(baseUrl) {
  const normalized = baseUrl.replace(/\/+$/, '');
  return normalized.endsWith('/chat/completions')
    ? normalized
    : `${normalized}/chat/completions`;
}

export function resetHoneyAI(chatId, userId) {
  const key = keyFor(chatId, userId);
  histories.delete(key);
  lastRequests.delete(key);
}

export async function askHoneyAI({ chatId, userId, userName, prompt }) {
  if (!config.aiBaseUrl || !config.aiModel) {
    const error = new Error('AI provider is not configured');
    error.code = 'NOT_CONFIGURED';
    throw error;
  }

  if (config.aiRequiresKey && !config.aiApiKey) {
    const error = new Error('AI_API_KEY is not configured');
    error.code = 'NOT_CONFIGURED';
    throw error;
  }

  const key = keyFor(chatId, userId);
  const now = Date.now();
  const previous = lastRequests.get(key) || 0;
  if (now - previous < COOLDOWN_MS) {
    const error = new Error('Honey AI cooldown');
    error.code = 'RATE_LIMIT';
    throw error;
  }
  lastRequests.set(key, now);
  pruneMaps();

  const history = histories.get(key) || [];
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history,
    { role: 'user', content: `${userName}: ${prompt}` }
  ];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const headers = { 'Content-Type': 'application/json' };
    if (config.aiApiKey) headers.Authorization = `Bearer ${config.aiApiKey}`;

    const response = await fetch(getChatCompletionsUrl(config.aiBaseUrl), {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.aiModel,
        messages,
        max_tokens: 350,
        temperature: 0.8,
        stream: false
      }),
      signal: controller.signal
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerMessage = data?.error?.message || data?.error || data?.message || 'request failed';
      console.error('[honey ai provider]', response.status, providerMessage);
      const error = new Error('AI provider request failed');
      error.code = response.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR';
      throw error;
    }

    const answer = data?.choices?.[0]?.message?.content?.trim();
    if (!answer) throw new Error('AI provider returned an empty response');

    const updated = [
      ...history,
      { role: 'user', content: `${userName}: ${prompt}` },
      { role: 'assistant', content: answer }
    ].slice(-MAX_HISTORY_MESSAGES);
    histories.set(key, updated);

    return answer.slice(0, 3900);
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('AI request timed out');
      timeoutError.code = 'TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
