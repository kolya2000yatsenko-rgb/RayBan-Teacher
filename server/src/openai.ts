// Тонкая обёртка над OpenAI REST API. Постоянный ключ используется только здесь, на сервере.

export class OpenAIError extends Error {
  constructor(public status: number, public code: string | undefined, message: string) { super(message); }
}

const BASE = "https://api.openai.com/v1";

async function call(apiKey: string, path: string, body: unknown, timeoutMs = 60_000): Promise<any> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new OpenAIError(504, timeout ? "timeout" : "network", timeout ? "OpenAI не ответил вовремя" : "Сервер не смог связаться с OpenAI");
  }
  const text = await res.text();
  let json: any = undefined;
  try { json = JSON.parse(text); } catch { /* не JSON */ }
  if (!res.ok) {
    const err = json?.error ?? {};
    throw new OpenAIError(res.status, err.code ?? err.type, err.message ?? text.slice(0, 300));
  }
  return json;
}

/** Понятное сообщение по-русски для ошибки OpenAI. */
export function humanOpenAIError(e: OpenAIError): string {
  if (e.status === 401) return "Ключ OpenAI на сервере недействителен. Обнови его: npx wrangler secret put OPENAI_API_KEY";
  if (e.code === "insufficient_quota" || e.code === "credit_balance_exhausted" || /no credits|quota/i.test(e.message)) return "На балансе OpenAI закончились деньги. Пополни баланс на platform.openai.com → Billing.";
  if (e.status === 429) return "OpenAI просит подождать (слишком много запросов). Попробуй через минуту.";
  if (e.status === 400 && /image/i.test(e.message)) return "OpenAI не смог обработать фото. Попробуй переснять.";
  if (e.code === "timeout") return "OpenAI долго не отвечает. Проверь интернет и попробуй ещё раз.";
  if (e.code === "network") return "Нет связи с OpenAI. Попробуй ещё раз.";
  if (e.status >= 500) return "У OpenAI временный сбой. Попробуй через минуту.";
  return `Ошибка OpenAI (${e.status}): ${e.message}`;
}

export interface VisionResult<T> { data: T; usage: any; model: string }

/** Responses API: фото + инструкция → строгий JSON по схеме. Ничего не сохраняется у OpenAI (store: false). */
export async function visionJson<T>(
  apiKey: string, model: string, system: string, schemaName: string, schema: object,
  imageDataUrl: string, userText: string,
): Promise<VisionResult<T>> {
  const json = await call(apiKey, "/responses", {
    model,
    store: false,
    input: [
      { role: "developer", content: [{ type: "input_text", text: system }] },
      {
        role: "user",
        content: [
          { type: "input_text", text: userText },
          { type: "input_image", image_url: imageDataUrl, detail: "high" },
        ],
      },
    ],
    text: { format: { type: "json_schema", name: schemaName, schema, strict: true } },
  });
  const message = (json.output ?? []).find((o: any) => o.type === "message");
  const part = message?.content?.find((c: any) => c.type === "output_text");
  const refusal = message?.content?.find((c: any) => c.type === "refusal");
  if (refusal) throw new OpenAIError(422, "refusal", `Модель отказалась: ${refusal.refusal}`);
  if (!part?.text) throw new OpenAIError(502, "empty", "OpenAI вернул пустой ответ");
  return { data: JSON.parse(part.text) as T, usage: json.usage ?? {}, model: json.model ?? model };
}

export interface SearchResult {
  answer: string;
  sources: { title: string; url: string }[];
  searchCalls: number;
  usage: any;
  model: string;
}

/**
 * «Ищи»: поиск в интернете инструментом OpenAI web_search.
 * tool_choice "required" — поиск обязателен; если он не выполнился или не дал источников,
 * бросаем ошибку, чтобы ответ «из памяти модели» не выдавался за найденный.
 */
export async function webSearch(apiKey: string, model: string, system: string, query: string): Promise<SearchResult> {
  const json = await call(apiKey, "/responses", {
    model,
    store: false,
    tools: [{ type: "web_search", search_context_size: "low" }],
    tool_choice: "required",
    include: ["web_search_call.action.sources"],
    input: [
      { role: "developer", content: [{ type: "input_text", text: system }] },
      { role: "user", content: [{ type: "input_text", text: query }] },
    ],
  }, 90_000);
  const output: any[] = json.output ?? [];
  const calls = output.filter((o) => o.type === "web_search_call");
  const completed = calls.filter((c) => c.status === "completed" || c.status === undefined);
  const message = output.find((o) => o.type === "message");
  const part = message?.content?.find((c: any) => c.type === "output_text");
  const cited = new Map<string, string>();
  for (const a of part?.annotations ?? []) {
    if (a.type === "url_citation" && a.url) cited.set(a.url, a.title ?? a.url);
  }
  for (const c of completed) {
    for (const s of c.action?.sources ?? []) {
      if (s.url && !cited.has(s.url) && cited.size < 8) cited.set(s.url, s.title ?? s.url);
    }
  }
  if (completed.length === 0) throw new OpenAIError(502, "no_search", "Поиск в интернете не выполнился — ответ не выдаю. Попробуй ещё раз.");
  if (cited.size === 0) throw new OpenAIError(404, "no_sources", "Поиск не нашёл источников по этому запросу. Попробуй сформулировать иначе.");
  // Убираем из озвучиваемого текста markdown-ссылки вида ([title](url)) — ссылки показываются отдельно.
  const answer = String(part?.text ?? "")
    .replace(/\(\[[^\]]*\]\([^)]*\)\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return {
    answer,
    sources: [...cited].map(([url, title]) => ({ url, title })),
    searchCalls: calls.length,
    usage: json.usage ?? {},
    model: json.model ?? model,
  };
}

/** Временный ключ для голосовой сессии Realtime (WebRTC в браузере / WebSocket в iOS). */
export async function realtimeClientSecret(apiKey: string, session: object, ttlSeconds: number) {
  return call(apiKey, "/realtime/client_secrets", {
    expires_after: { anchor: "created_at", seconds: ttlSeconds },
    session,
  });
}

/** Временный ключ для сессии перевода речи. */
export async function translationClientSecret(apiKey: string, session: object) {
  return call(apiKey, "/realtime/translations/client_secrets", { session });
}
