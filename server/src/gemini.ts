// Google Gemini API (бесплатный уровень). Ключ GEMINI_API_KEY живёт только на сервере.
// Проверено на ключе пользователя 2026-12-01: фото → текст работает на *-flash-lite,
// TTS работает на gemini-3.8-flash-tts; поиск Google на бесплатном уровне — квота 0.

import { OpenAIError as ProviderError } from "./openai.ts";

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

async function call(key: string, model: string, body: unknown, timeoutMs = 60_000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new ProviderError(504, timeout ? "timeout" : "network", timeout ? "Gemini не ответил вовремя" : "Сервер не смог связаться с Gemini");
  }
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.error) {
    const e = json.error ?? {};
    throw new ProviderError(e.code ?? res.status, e.status, e.message ?? `HTTP ${res.status}`);
  }
  return json;
}

/** Пробует модели по очереди: бесплатный уровень часто отвечает 503 «перегружено». */
async function withFallback<T>(models: string[], fn: (m: string) => Promise<T>): Promise<T> {
  let last: unknown;
  for (const m of models) {
    try { return await fn(m); }
    catch (e) {
      last = e;
      if (e instanceof ProviderError && [429, 500, 503, 504].includes(e.status)) continue;
      throw e;
    }
  }
  throw last;
}

export function humanGeminiError(e: ProviderError): string {
  if (e.status === 400 && /API key/i.test(e.message)) return "Ключ Gemini на сервере недействителен. Обнови его: npx wrangler secret put GEMINI_API_KEY";
  if (e.status === 403) return "Ключ Gemini не имеет доступа. Проверь его в aistudio.google.com.";
  if (e.status === 429) return "Бесплатный лимит Gemini на сейчас исчерпан. Подожди минуту (или до завтра) и попробуй снова.";
  if (e.status === 503) return "Бесплатные модели Gemini сейчас перегружены. Попробуй через минуту.";
  if (e.code === "timeout") return "Gemini долго не отвечает. Проверь интернет и попробуй ещё раз.";
  if (e.code === "network") return "Нет связи с Gemini. Попробуй ещё раз.";
  return `Ошибка Gemini (${e.status}): ${e.message.slice(0, 200)}`;
}

export interface GeminiVision<T> { data: T; model: string; usage: any }

/** Фото + инструкция → строгий JSON по схеме. */
export async function geminiVisionJson<T>(
  key: string, models: string[], system: string, schema: object, imageDataUrl: string, userText: string,
): Promise<GeminiVision<T>> {
  const m = /^data:(image\/[a-z]+);base64,(.+)$/s.exec(imageDataUrl);
  if (!m) throw new ProviderError(400, "bad_image", "Неверный формат фото");
  return withFallback(models, async (model) => {
    const json = await call(key, model, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: userText }, { inline_data: { mime_type: m[1], data: m[2] } }] }],
      generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema, temperature: 0.2 },
    }, 90_000);
    const text = (json.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("");
    if (!text) throw new ProviderError(502, "empty", `Gemini вернул пустой ответ (${json.candidates?.[0]?.finishReason ?? "?"})`);
    return { data: JSON.parse(text) as T, model, usage: json.usageMetadata ?? {} };
  });
}

/** Короткий текстовый ответ (для «Короче» / «Объясни проще»). */
export async function geminiText(key: string, models: string[], system: string, text: string): Promise<string> {
  return withFallback(models, async (model) => {
    const json = await call(key, model, {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: { temperature: 0.3 },
    });
    return (json.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? "").join("").trim();
  });
}

/** Русская речь. Возвращает PCM16 моно 24 кГц (как ждёт iOS-плеер), без WAV-заголовка. */
export async function geminiSpeech(key: string, models: string[], voice: string, text: string, slow: boolean): Promise<{ pcm: Uint8Array; model: string }> {
  const prompt = (slow ? "Прочитай по-русски медленно и чётко, с паузами между фразами:\n" : "Прочитай по-русски спокойно и чётко:\n") + text;
  return withFallback(models, async (model) => {
    const json = await call(key, model, {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }, 90_000);
    const part = (json.candidates?.[0]?.content?.parts ?? []).find((p: any) => p.inlineData?.data);
    if (!part) throw new ProviderError(502, "no_audio", "Gemini не вернул звук");
    const bytes = Uint8Array.from(atob(part.inlineData.data), (c) => c.charCodeAt(0));
    return { pcm: stripWav(bytes), model };
  });
}

/** Если пришёл WAV — отрезаем заголовок до блока data; если сырой PCM — возвращаем как есть. */
function stripWav(b: Uint8Array): Uint8Array {
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (b.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return b;
  let o = 12;
  while (o + 8 <= b.length) {
    const size = b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24);
    if (tag(o) === "data") return b.subarray(o + 8, Math.min(b.length, o + 8 + size));
    o += 8 + size + (size % 2);
  }
  return b;
}
