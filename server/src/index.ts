// RayBan Teacher — сервер. Все запросы к OpenAI идут через него или по временным ключам,
// которые он выдаёт. Постоянный ключ OPENAI_API_KEY никогда не уходит клиенту.

import {
  EXPLAIN_SCHEMA, EXPLAIN_SYSTEM, SEARCH_SYSTEM, SEARCH_TOOL, SEARCH_TOOL_HINT, SPEAK_INSTRUCTIONS, TRANSLATE_SCHEMA,
  TRANSLATE_SYSTEM, VISION_TOOLS, VISION_TOOLS_HINT, dialogInstructions,
} from "./prompts.ts";
import {
  OpenAIError, humanOpenAIError, realtimeClientSecret, translationClientSecret, visionJson, webSearch,
} from "./openai.ts";
import {
  WEB_SEARCH_PER_CALL, realtimeCost, textCost, translateReservation, voiceReservation, type RealtimeUsage,
} from "./pricing.ts";
import { LimitError, UsageStore } from "./usage.ts";

export interface Env {
  OPENAI_API_KEY: string;
  APP_TOKEN: string;
  USAGE: KVNamespace;
  VISION_MODEL: string;
  SEARCH_MODEL?: string;
  VOICE_MODEL: string;
  TRANSLATE_MODEL: string;
  TRANSCRIBE_MODEL: string;
  VOICE_NAME: string;
  DAILY_LIMIT_USD: string;
  MONTHLY_LIMIT_USD: string;
  MAX_SESSION_MINUTES: string;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // после base64; клиент уменьшает фото до ~2048px
const VISION_ESTIMATE_USD = 0.02; // верхняя оценка одного фото-запроса для проверки лимита

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });

    try {
      if (url.pathname === "/api/health" && req.method === "GET") {
        // Не раскрывает секреты: только «настроено / не настроено».
        return json({
          ok: true,
          openaiKeyConfigured: Boolean(env.OPENAI_API_KEY?.startsWith("sk-")),
          appTokenConfigured: Boolean(env.APP_TOKEN && env.APP_TOKEN.length >= 12),
          models: { vision: env.VISION_MODEL, voice: env.VOICE_MODEL, translate: env.TRANSLATE_MODEL },
        });
      }

      requireAuth(req, env);
      if (!env.OPENAI_API_KEY) return fail(500, "На сервере не задан ключ OpenAI (OPENAI_API_KEY).");
      const usage = new UsageStore(env.USAGE, {
        dailyUsd: Number(env.DAILY_LIMIT_USD),
        monthlyUsd: Number(env.MONTHLY_LIMIT_USD),
        maxSessionMinutes: Number(env.MAX_SESSION_MINUTES),
      });

      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/usage":
          return json(await usage.summary());

        case "PUT /api/settings":
          return json({ limits: await usage.setLimits(await req.json()) });

        case "POST /api/vision":
          return await handleVision(req, env, usage);

        case "POST /api/search":
          return await handleSearch(req, env, usage);

        case "POST /api/realtime/token":
          return await handleRealtimeToken(req, env, usage);

        case "POST /api/translate/token":
          return await handleTranslateToken(env, usage);

        case "POST /api/usage/report":
          return await handleUsageReport(req, env, usage);
      }
      return fail(404, "Неизвестный адрес API");
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      if (e instanceof LimitError) return fail(402, e.message, "limit");
      if (e instanceof OpenAIError) return fail(e.status === 401 ? 502 : e.status, humanOpenAIError(e), e.code);
      console.error("unexpected", e);
      return fail(500, "Внутренняя ошибка сервера. Попробуй ещё раз.");
    }
  },
} satisfies ExportedHandler<Env>;

// ---------- «Перевести текст» и «Объяснить» ----------

async function handleVision(req: Request, env: Env, usage: UsageStore): Promise<Response> {
  const body = await req.json<{ mode?: string; image?: string; question?: string }>();
  const mode = body.mode === "explain" ? "explain" : "translate";
  const image = body.image ?? "";
  if (!/^data:image\/(jpeg|png|webp|heic);base64,/.test(image)) throw new HttpError(400, "Нет фото или неверный формат (нужен JPEG/PNG).");
  if (image.length > MAX_IMAGE_BYTES) throw new HttpError(413, "Фото слишком большое. Приложение должно уменьшать его перед отправкой.");

  await usage.ensureBudget(VISION_ESTIMATE_USD);

  const userText = mode === "translate"
    ? "Read and translate the English text in this photo. Follow the honesty rules."
    : `Explain this task/topic to me in simple Russian.${body.question ? ` My question: ${body.question.slice(0, 500)}` : ""}`;

  const started = Date.now();
  const r = await visionJson<Record<string, unknown>>(
    env.OPENAI_API_KEY, env.VISION_MODEL,
    mode === "translate" ? TRANSLATE_SYSTEM : EXPLAIN_SYSTEM,
    mode === "translate" ? "translation" : "explanation",
    mode === "translate" ? TRANSLATE_SCHEMA : EXPLAIN_SCHEMA,
    image, userText,
  );
  const cost = textCost(env.VISION_MODEL, r.usage);
  await usage.addSpent(cost);
  // Фото нигде не сохраняется: оно живёт только в памяти на время этого запроса.
  return json({ mode, result: r.data, costUsd: cost, latencyMs: Date.now() - started, model: r.model });
}

// ---------- «Ищи» ----------

async function handleSearch(req: Request, env: Env, usage: UsageStore): Promise<Response> {
  const body = await req.json<{ query?: string }>();
  const query = (body.query ?? "").trim().slice(0, 500);
  if (!query) throw new HttpError(400, "Пустой поисковый запрос.");
  await usage.ensureBudget(0.05);
  const started = Date.now();
  const r = await webSearch(env.OPENAI_API_KEY, env.SEARCH_MODEL ?? env.VISION_MODEL, SEARCH_SYSTEM, query);
  const cost = textCost(env.SEARCH_MODEL ?? env.VISION_MODEL, r.usage) + r.searchCalls * WEB_SEARCH_PER_CALL;
  await usage.addSpent(cost);
  return json({
    query, answer_ru: r.answer, sources: r.sources, searched: true,
    costUsd: cost, latencyMs: Date.now() - started, model: r.model,
  });
}

// ---------- Голос: «прочитать вслух» и «Задать вопрос» ----------

async function handleRealtimeToken(req: Request, env: Env, usage: UsageStore): Promise<Response> {
  const body = await req.json<{ purpose?: string; transport?: string; context?: string; visionTools?: boolean }>();
  const purpose = body.purpose === "dialog" ? "dialog" : "speak";
  const limits = await usage.limits();
  const minutes = purpose === "dialog" ? limits.maxSessionMinutes : Math.min(5, limits.maxSessionMinutes);
  const reserve = voiceReservation(env.VOICE_MODEL, minutes);
  await usage.ensureBudget(reserve);

  // iOS-приложение говорит с Realtime по WebSocket и само кодирует PCM16 24 кГц.
  // Браузер — по WebRTC, там формат согласуется автоматически.
  const pcm = body.transport === "websocket" ? { format: { type: "audio/pcm", rate: 24000 } } : {};
  const session = {
    type: "realtime",
    model: env.VOICE_MODEL,
    output_modalities: ["audio"],
    instructions: purpose === "dialog"
      ? dialogInstructions(body.context) + SEARCH_TOOL_HINT + (body.visionTools ? VISION_TOOLS_HINT : "")
      : SPEAK_INSTRUCTIONS,
    // В разговоре: поиск в интернете (по явной просьбе) и, в iOS-приложении, снимок очками голосом.
    ...(purpose === "dialog"
      ? { tools: body.visionTools ? [SEARCH_TOOL, ...VISION_TOOLS] : [SEARCH_TOOL], tool_choice: "auto" }
      : {}),
    audio: {
      input: {
        ...pcm,
        // В режиме «прочитать вслух» микрофон не нужен: VAD выключен, клиент не шлёт звук.
        turn_detection: purpose === "dialog" ? { type: "semantic_vad", interrupt_response: true } : null,
        transcription: purpose === "dialog" ? { model: env.TRANSCRIBE_MODEL, language: "ru" } : undefined,
        noise_reduction: purpose === "dialog" ? { type: "near_field" } : undefined,
      },
      output: { ...pcm, voice: env.VOICE_NAME },
    },
  };

  const secret = await realtimeClientSecret(env.OPENAI_API_KEY, session, 120);
  const reservationId = await usage.reserve(`voice-${purpose}`, reserve);
  return json({
    clientSecret: secret.value,
    expiresAt: secret.expires_at,
    model: env.VOICE_MODEL,
    reservationId,
    maxSessionSeconds: minutes * 60,
  });
}

// ---------- «Перевод речи» ----------

async function handleTranslateToken(env: Env, usage: UsageStore): Promise<Response> {
  const limits = await usage.limits();
  const reserve = translateReservation(limits.maxSessionMinutes);
  await usage.ensureBudget(reserve);
  const secret = await translationClientSecret(env.OPENAI_API_KEY, {
    model: env.TRANSLATE_MODEL,
    audio: { output: { language: "ru" } },
  });
  const reservationId = await usage.reserve("translate", reserve);
  return json({
    clientSecret: secret.value,
    expiresAt: secret.expires_at,
    model: env.TRANSLATE_MODEL,
    reservationId,
    maxSessionSeconds: limits.maxSessionMinutes * 60,
  });
}

// ---------- Отчёт клиента о фактическом расходе голосовой сессии ----------

async function handleUsageReport(req: Request, env: Env, usage: UsageStore): Promise<Response> {
  const body = await req.json<{
    reservationId?: string; kind?: string; final?: boolean;
    realtimeUsage?: RealtimeUsage[]; seconds?: number;
  }>();
  if (!body.reservationId) throw new HttpError(400, "Нет reservationId");
  let actual = 0;
  if (body.kind === "translate") {
    actual = translateReservation(Math.max(0, Number(body.seconds ?? 0)) / 60);
  } else {
    for (const u of body.realtimeUsage ?? []) actual += realtimeCost(env.VOICE_MODEL, u);
  }
  const ok = await usage.settle(body.reservationId, actual, Boolean(body.final));
  return json({ ok, actualUsd: actual });
}

// ---------- Утилиты ----------

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

function requireAuth(req: Request, env: Env) {
  if (!env.APP_TOKEN || env.APP_TOKEN.length < 12) throw new HttpError(500, "На сервере не задан APP_TOKEN (минимум 12 символов).");
  const got = (req.headers.get("X-App-Token") ?? "").trim();
  if (!got) throw new HttpError(401, "Код доступа не введён. Открой «Настройки» и введи APP_TOKEN — пароль, который ты задал на сервере.");
  if (timingSafeEqual(got, env.APP_TOKEN.trim())) return;
  // Частая путаница: в поле кода вставлен ключ OpenAI. Сам ключ не показываем и не логируем.
  if (/^sk-/.test(got)) {
    throw new HttpError(401, "В поле «Код доступа» вставлен ключ OpenAI (начинается с sk-). Сюда нужен APP_TOKEN — твой пароль для сервера. Ключ OpenAI вводится только на сервере. Удали ключ из этого поля.");
  }
  throw new HttpError(401, "Код доступа не совпадает с APP_TOKEN на сервере. Проверь, что вводишь тот же пароль, который задал командой «wrangler secret put APP_TOKEN» (или в файле .dev.vars для локального сервера).");
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function fail(status: number, message: string, code?: string): Response {
  return json({ error: { message, code } }, status);
}
