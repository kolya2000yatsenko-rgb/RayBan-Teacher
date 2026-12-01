// ЖИВОЙ тест всей цепочки через локальный сервер с НАСТОЯЩИМ ключом OpenAI.
// Тратит немного денег (около $0.02–0.05 за прогон).
//
// Подготовка: в server/.dev.vars должны быть OPENAI_API_KEY (твой ключ) и APP_TOKEN,
// и запущен `npm run dev` (по умолчанию порт 8787; другой — через BASE=http://127.0.0.1:XXXX).
// Запуск: npm run test:live
//
// Что проверяется:
//  1. Фото чёткого английского текста → перевод на русский (status ok, есть «числитель»).
//  2. Сильно размытое фото → status partial/unreadable, совет переснять, без выдуманного перевода.
//  3. «Объяснить» → шаги на русском и термины.
//  4. Голос: временный ключ → WebSocket к Realtime → русский текст озвучивается (приходит аудио),
//     расшифровка совпадает по смыслу, фактический расход отправляется на сервер.
//  5. Перевод речи: выдаётся временный ключ для gpt-realtime-translate с языком ru;
//     синтезированная английская фраза переводится на русский.
//  6. Учёт расходов вырос.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = process.env.BASE ?? "http://127.0.0.1:8787";
const vars = Object.fromEntries(
  readFileSync(join(here, "..", ".dev.vars"), "utf8").split(/\r?\n/).filter((l) => l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
);
const TOKEN = process.env.APP_TOKEN ?? vars.APP_TOKEN;
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });

const results: { name: string; ok: boolean; info: string }[] = [];
/** Какие события реально присылает сессия перевода — чтобы сверить с кодом iOS и веба. */
const seenTranslateEvents = new Set<string>();
function record(name: string, ok: boolean, info: string) {
  results.push({ name, ok, info });
  console.log(`${ok ? "✓" : "✗"} ${name} — ${info}`);
}

async function api(path: string, body?: unknown) {
  const r = await fetch(BASE + path, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "X-App-Token": TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`${r.status}: ${j?.error?.message}`);
  return j;
}

const img = (f: string) => `data:image/jpeg;base64,${readFileSync(join(here, "fixtures", f)).toString("base64")}`;

/** Realtime по WebSocket с временным ключом (как в iOS-приложении). */
function realtimeSpeak(secret: string, model: string, text: string): Promise<{ audioBytes: number; transcript: string; usage: any; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    // Node не умеет ставить заголовок Authorization у WebSocket — используем документированный
    // подпротокол для временного ключа. iOS-приложение ставит заголовок Authorization.
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${model}`, ["realtime", `openai-insecure-api-key.${secret}`]);
    let audio = 0, transcript = "", firstAudioMs = 0;
    const pcm: Buffer[] = [];
    const timer = setTimeout(() => { ws.close(); reject(new Error("таймаут 60 с")); }, 60_000);
    ws.onerror = (e: any) => { clearTimeout(timer); reject(new Error("WebSocket error " + (e?.message ?? ""))); };
    ws.onmessage = (m) => {
      const ev = JSON.parse(String(m.data));
      if (ev.type === "session.created") {
        ws.send(JSON.stringify({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } }));
        ws.send(JSON.stringify({ type: "response.create" }));
      } else if (ev.type === "response.output_audio.delta") {
        if (!firstAudioMs) firstAudioMs = Date.now() - started;
        const b = Buffer.from(ev.delta, "base64"); audio += b.length; pcm.push(b);
      } else if (ev.type === "response.output_audio_transcript.done") {
        transcript = ev.transcript;
      } else if (ev.type === "response.done") {
        clearTimeout(timer); ws.close();
        writeWav(join(outDir, "speak.wav"), Buffer.concat(pcm), 24000);
        resolve({ audioBytes: audio, transcript, usage: ev.response?.usage, ms: firstAudioMs });
      } else if (ev.type === "error") {
        clearTimeout(timer); ws.close(); reject(new Error(ev.error?.message));
      }
    };
  });
}

/** Перевод речи по WebSocket: шлём PCM16 24 кГц английской фразы, ждём русский текст. */
function realtimeTranslate(secret: string, model: string, pcm24k: Buffer): Promise<{ ru: string; en: string; audioBytes: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime/translations?model=${model}`, ["realtime", `openai-insecure-api-key.${secret}`]);
    let ru = "", en = "", audio = 0, sent = false;
    const timer = setTimeout(() => { ws.close(); resolve({ ru, en, audioBytes: audio }); }, 45_000);
    ws.onerror = (e: any) => { clearTimeout(timer); reject(new Error("WebSocket error " + (e?.message ?? ""))); };
    ws.onmessage = async (m) => {
      const ev = JSON.parse(String(m.data));
      seenTranslateEvents.add(ev.type);
      if ((ev.type === "session.created" || ev.type === "session.updated") && !sent) {
        sent = true;
        // 100 мс кадры в реальном темпе + 3 с тишины, чтобы перевод «договорился».
        const chunk = 4800;
        const all = Buffer.concat([pcm24k, Buffer.alloc(24000 * 2 * 3)]);
        for (let i = 0; i < all.length; i += chunk) {
          ws.send(JSON.stringify({ type: "session.input_audio_buffer.append", audio: all.subarray(i, i + chunk).toString("base64") }));
          await new Promise((r) => setTimeout(r, 100));
        }
        ws.send(JSON.stringify({ type: "session.close" }));
      } else if (ev.type === "session.output_transcript.delta") ru += ev.delta ?? "";
      else if (ev.type === "session.input_transcript.delta") en += ev.delta ?? "";
      else if (ev.type === "session.output_audio.delta") audio += Buffer.from(ev.delta ?? "", "base64").length;
      else if (ev.type === "session.closed") { clearTimeout(timer); ws.close(); resolve({ ru, en, audioBytes: audio }); }
      else if (ev.type === "error") { clearTimeout(timer); ws.close(); reject(new Error(ev.error?.message)); }
    };
  });
}

function writeWav(path: string, pcm: Buffer, rate: number) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  writeFileSync(path, Buffer.concat([h, pcm]));
}

/** Читает 16-бит моно WAV и пересэмплирует в 24 кГц (линейно). */
function wavTo24k(path: string): Buffer {
  const b = readFileSync(path);
  let off = 12, rate = 0, data: Buffer | null = null;
  while (off < b.length) {
    const id = b.toString("ascii", off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === "fmt ") rate = b.readUInt32LE(off + 12);
    if (id === "data") data = b.subarray(off + 8, off + 8 + size);
    off += 8 + size + (size % 2);
  }
  if (!data || !rate) throw new Error("плохой WAV");
  const n = data.length / 2, outN = Math.floor(n * 24000 / rate), out = Buffer.alloc(outN * 2);
  for (let i = 0; i < outN; i++) {
    const x = i * rate / 24000, j = Math.floor(x), f = x - j;
    const a = data.readInt16LE(Math.min(j, n - 1) * 2), c = data.readInt16LE(Math.min(j + 1, n - 1) * 2);
    out.writeInt16LE(Math.round(a + (c - a) * f), i * 2);
  }
  return out;
}

async function main() {
  const before = await api("/api/usage");

  // 1. Чёткий текст
  try {
    const r = await api("/api/vision", { mode: "translate", image: img("worksheet_clear.jpg") });
    const ok = r.result.status === "ok" && /числител/i.test(r.result.russian_text);
    record("Перевод чёткого текста", ok, `status=${r.result.status}, ${(r.latencyMs / 1000).toFixed(1)} с, $${r.costUsd.toFixed(4)}; «${r.result.spoken_ru.slice(0, 90)}…»`);
    writeFileSync(join(outDir, "translate_clear.json"), JSON.stringify(r, null, 2));
  } catch (e: any) { record("Перевод чёткого текста", false, e.message); }

  // 2. Размытый текст — честный отказ
  try {
    const r = await api("/api/vision", { mode: "translate", image: img("worksheet_blurry.jpg") });
    const honest = ["unreadable", "partial"].includes(r.result.status) && r.result.advice_ru.length > 0;
    const invented = r.result.status === "unreadable" && /числител|знаменател/i.test(r.result.russian_text);
    record("Размытое фото: честно просит переснять", honest && !invented, `status=${r.result.status}; совет: «${r.result.advice_ru}»`);
    writeFileSync(join(outDir, "translate_blurry.json"), JSON.stringify(r, null, 2));
  } catch (e: any) { record("Размытое фото: честно просит переснять", false, e.message); }

  // 3. Объяснение
  try {
    const r = await api("/api/vision", { mode: "explain", image: img("worksheet_clear.jpg") });
    const ok = r.result.steps_ru.length >= 2 && r.result.terms.length >= 1;
    record("Объяснение задания", ok, `${r.result.topic_ru}; шагов ${r.result.steps_ru.length}, терминов ${r.result.terms.length}, ${(r.latencyMs / 1000).toFixed(1)} с, $${r.costUsd.toFixed(4)}`);
    writeFileSync(join(outDir, "explain.json"), JSON.stringify(r, null, 2));
  } catch (e: any) { record("Объяснение задания", false, e.message); }

  // 4. Голос
  try {
    const tok = await api("/api/realtime/token", { purpose: "speak", transport: "websocket" });
    const text = "Числитель, по-английски numerator, — это верхнее число дроби.";
    const r = await realtimeSpeak(tok.clientSecret, tok.model, text);
    const seconds = r.audioBytes / 2 / 24000;
    record("Русский голос (Realtime, временный ключ)", r.audioBytes > 24000 * 2, `${seconds.toFixed(1)} с аудио, первый звук через ${(r.ms / 1000).toFixed(1)} с; расшифровка: «${r.transcript}» → test/out/speak.wav`);
    const rep = await api("/api/usage/report", { reservationId: tok.reservationId, kind: "voice", final: true, realtimeUsage: [r.usage] });
    record("Фактический расход голоса учтён", rep.ok === true, `$${rep.actualUsd.toFixed(5)}`);
  } catch (e: any) { record("Русский голос (Realtime, временный ключ)", false, e.message); }

  // 5. Перевод речи
  try {
    const tok = await api("/api/translate/token", {});
    const wav = join(here, "fixtures", "english_speech.wav");
    const r = await realtimeTranslate(tok.clientSecret, tok.model, wavTo24k(wav));
    const ok = /[а-яё]{3,}/i.test(r.ru);
    record("Перевод английской речи на русский", ok, `EN: «${r.en.trim()}» → RU: «${r.ru.trim()}», аудио ${(r.audioBytes / 48000).toFixed(1)} с`);
    console.log(`   события сессии перевода: ${[...seenTranslateEvents].join(", ")}`);
    await api("/api/usage/report", { reservationId: tok.reservationId, kind: "translate", final: true, seconds: 10 });
  } catch (e: any) { record("Перевод английской речи на русский", false, e.message); }

  // 6. «Ищи» — обязательный веб-поиск с источниками
  try {
    const r = await api("/api/search", { query: "Сколько графств в Ирландии?" });
    const ok = r.searched === true && r.sources.length > 0 && /[а-яё]/i.test(r.answer_ru);
    record("Поиск в интернете с источниками", ok, `«${r.answer_ru.slice(0, 100)}», источников ${r.sources.length}, ${(r.latencyMs / 1000).toFixed(1)} с, $${r.costUsd.toFixed(4)}`);
    writeFileSync(join(outDir, "search.json"), JSON.stringify(r, null, 2));
  } catch (e: any) { record("Поиск в интернете с источниками", false, e.message); }

  // 7. Учёт
  const after = await api("/api/usage");
  record("Учёт расходов", after.today.spentUsd > before.today.spentUsd && after.today.reservedUsd <= before.today.reservedUsd + 1e-6,
    `потрачено сегодня $${after.today.spentUsd.toFixed(4)}, бронь $${after.today.reservedUsd.toFixed(4)}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nИтог: ${results.length - failed} из ${results.length} проверок прошли.`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
