// Цены OpenAI в долларах за 1 млн токенов (или за минуту).
// Источник: https://developers.openai.com/api/docs/pricing — сверено 2026-12-01.
// Если OpenAI поменяет цены, обнови этот файл: учёт расходов считается по нему.

export interface TextModelPrice { input: number; cachedInput: number; output: number }

export const TEXT_PRICES: Record<string, TextModelPrice> = {
  "gpt-6.1-terra": { input: 1.0, cachedInput: 0.05, output: 5.0 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5 },
  "gpt-6.2-sol": { input: 2.0, cachedInput: 0.1, output: 10.0 },
};

export interface RealtimePrice {
  audioIn: number; audioCachedIn: number; audioOut: number;
  textIn: number; textCachedIn: number; textOut: number;
  imageIn: number;
}

export const REALTIME_PRICES: Record<string, RealtimePrice> = {
  "gpt-realtime-2.1-mini": {
    audioIn: 10, audioCachedIn: 0.3, audioOut: 20,
    textIn: 0.6, textCachedIn: 0.06, textOut: 2.4,
    imageIn: 0.8,
  },
  "gpt-realtime-2.1": {
    audioIn: 32, audioCachedIn: 0.4, audioOut: 64,
    textIn: 4, textCachedIn: 0.4, textOut: 24,
    imageIn: 5,
  },
};

/** Веб-поиск (инструмент web_search в Responses API): $10 за 1000 вызовов + токены модели. */
export const WEB_SEARCH_PER_CALL = 0.01;

/** За минуту. */
export const PER_MINUTE: Record<string, number> = {
  "gpt-realtime-translate": 0.034,
  "gpt-transcribe": 0.0045,
};

const M = 1_000_000;

export function textCost(model: string, u: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } }): number {
  const p = TEXT_PRICES[model];
  if (!p) throw new Error(`Нет цены для модели ${model} — добавь её в pricing.ts`);
  const cached = u.input_tokens_details?.cached_tokens ?? 0;
  const fresh = Math.max(0, (u.input_tokens ?? 0) - cached);
  return (fresh * p.input + cached * p.cachedInput + (u.output_tokens ?? 0) * p.output) / M;
}

/** usage из события Realtime `response.done`. */
export interface RealtimeUsage {
  input_token_details?: {
    audio_tokens?: number; text_tokens?: number; image_tokens?: number; cached_tokens?: number;
    cached_tokens_details?: { audio_tokens?: number; text_tokens?: number; image_tokens?: number };
  };
  output_token_details?: { audio_tokens?: number; text_tokens?: number };
}

export function realtimeCost(model: string, u: RealtimeUsage): number {
  const p = REALTIME_PRICES[model];
  if (!p) throw new Error(`Нет цены для модели ${model} — добавь её в pricing.ts`);
  const i = u.input_token_details ?? {};
  const c = i.cached_tokens_details ?? {};
  const o = u.output_token_details ?? {};
  const audioFresh = Math.max(0, (i.audio_tokens ?? 0) - (c.audio_tokens ?? 0));
  const textFresh = Math.max(0, (i.text_tokens ?? 0) - (c.text_tokens ?? 0));
  return (
    audioFresh * p.audioIn + (c.audio_tokens ?? 0) * p.audioCachedIn +
    textFresh * p.textIn + (c.text_tokens ?? 0) * p.textCachedIn +
    (i.image_tokens ?? 0) * p.imageIn +
    (o.audio_tokens ?? 0) * p.audioOut + (o.text_tokens ?? 0) * p.textOut
  ) / M;
}

/**
 * Резерв на голосовую сессию: верхняя оценка, которую сервер «бронирует» при выдаче
 * временного токена. Когда приложение присылает фактический расход, резерв заменяется им.
 * Если приложение упало и ничего не прислало — резерв остаётся (лучше переоценить, чем
 * незаметно превысить лимит).
 * Оценка для mini: ~600 аудио-токенов/мин на вход, ~1200/мин на выход, плюс повторное
 * чтение контекста в каждом ответе — берём с запасом $0.06 за минуту.
 */
export function voiceReservation(model: string, minutes: number): number {
  const perMinute = model === "gpt-realtime-2.1" ? 0.2 : 0.06;
  return perMinute * minutes;
}

export function translateReservation(minutes: number): number {
  // Перевод тарифицируется поминутно + распознавание исходной речи.
  return (PER_MINUTE["gpt-realtime-translate"] + PER_MINUTE["gpt-transcribe"]) * minutes;
}
