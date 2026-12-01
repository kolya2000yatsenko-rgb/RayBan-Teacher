// «Учитель» — тестовый веб-клиент. Камера телефона вместо камеры очков (ТЕСТОВЫЙ РЕЖИМ).
// Голос идёт в OpenAI Realtime по WebRTC с временным ключом, который выдаёт наш сервер.

const $ = (id) => document.getElementById(id);
const OPENAI = "https://api.openai.com/v1";
const MAX_IMAGE_SIDE = 2048;

const state = {
  token: safeGet("appToken") ?? "",
  lastSpoken: "",          // последнее, что озвучили (для «Повтори», «Медленнее»…)
  lastContext: "",         // последнее объяснение по фото — контекст для вопросов
  speaker: null,           // голосовая сессия «прочитать вслух»
  dialog: null,            // голосовая сессия «Задать вопрос»
  interpret: null,         // сессия «Перевод речи»
  audioCtx: null,
  audioEl: null,
};

// ---------- Хранилище (только удобство: код доступа) ----------
function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch { /* приватный режим */ } }

// ---------- Индикаторы ----------
function setNet() {
  const on = navigator.onLine;
  $("net").textContent = on ? "Сеть: есть" : "Сеть: НЕТ интернета";
  $("net").className = "pill" + (on ? "" : " bad");
}
window.addEventListener("online", setNet);
window.addEventListener("offline", setNet);

function setMic(on, label) {
  $("mic").textContent = on ? `🔴 Микрофон включён${label ? " — " + label : ""}` : "Микрофон выключен";
  $("mic").className = "pill " + (on ? "on" : "off");
}
let sending = 0;
function setSending(delta, text = "📤 Отправка в OpenAI…") {
  sending = Math.max(0, sending + delta);
  $("send").textContent = text;
  $("send").classList.toggle("hidden", sending === 0);
}

function showMessage(html, kind = "") {
  const el = $("message");
  el.innerHTML = `<div class="${kind}">${html}</div>`;
  el.classList.remove("hidden");
}
function clearMessage() { $("message").classList.add("hidden"); }
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

// ---------- Запросы к нашему серверу ----------
async function api(path, body, method = body ? "POST" : "GET") {
  if (!navigator.onLine) throw new Error("Нет интернета. Подключись к Wi-Fi или мобильным данным.");
  if (!state.token) throw new Error("Укажи код доступа к серверу в «Настройках».");
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json", "X-App-Token": state.token },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("Сервер недоступен. Проверь интернет.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message ?? `Ошибка сервера (${res.status})`);
  return data;
}

// ---------- Аудио: разблокировка на iOS и измерение громкости ответа ----------
function unlockAudio() {
  if (!state.audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new Ctx();
  }
  state.audioCtx.resume?.();
  if (!state.audioEl) {
    state.audioEl = new Audio();
    state.audioEl.autoplay = true;
    state.audioEl.playsInline = true;
  }
  state.audioEl.play?.().catch(() => {});
}

/** Следит за громкостью удалённого звука; onChange(true/false) — «ассистент сейчас говорит». */
function watchLevel(stream, onChange) {
  const ctx = state.audioCtx;
  if (!ctx) return () => {};
  const src = ctx.createMediaStreamSource(stream);
  const an = ctx.createAnalyser();
  an.fftSize = 512;
  src.connect(an);
  const buf = new Uint8Array(an.fftSize);
  let speaking = false, quietSince = 0, raf = 0, alive = true;
  const tick = () => {
    if (!alive) return;
    an.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) { const x = (v - 128) / 128; sum += x * x; }
    const rms = Math.sqrt(sum / buf.length);
    const now = performance.now();
    if (rms > 0.02) { quietSince = 0; if (!speaking) { speaking = true; onChange(true); } }
    else if (speaking) {
      if (!quietSince) quietSince = now;
      if (now - quietSince > 400) { speaking = false; onChange(false); }
    }
    raf = requestAnimationFrame(tick);
  };
  tick();
  return () => { alive = false; cancelAnimationFrame(raf); src.disconnect(); };
}

// ---------- Подключение к OpenAI Realtime по WebRTC ----------
async function connectWebRTC({ secret, callsUrl, micStream, onEvent }) {
  const pc = new RTCPeerConnection();
  const remote = new Promise((resolve) => {
    pc.ontrack = (e) => resolve(e.streams[0]);
  });
  if (micStream) pc.addTrack(micStream.getAudioTracks()[0], micStream);
  else pc.addTransceiver("audio", { direction: "recvonly" });
  const dc = pc.createDataChannel("oai-events");
  dc.onmessage = (e) => { try { onEvent(JSON.parse(e.data)); } catch { /* ignore */ } };
  const opened = new Promise((resolve, reject) => {
    dc.onopen = resolve;
    setTimeout(() => reject(new Error("OpenAI не ответил при подключении голоса")), 15000);
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  let r;
  try {
    r = await fetch(callsUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/sdp" },
      body: offer.sdp,
    });
  } catch {
    pc.close();
    throw new Error("Нет связи с OpenAI для голоса. Проверь интернет.");
  }
  if (!r.ok) { pc.close(); throw new Error(`OpenAI не принял голосовое подключение (${r.status}). ${(await r.text()).slice(0, 200)}`); }
  await pc.setRemoteDescription({ type: "answer", sdp: await r.text() });
  await opened;
  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(pc.connectionState)) onEvent({ type: "_connection_lost" });
  };
  return { pc, dc, remote: await remote };
}

function send(dc, ev) { if (dc?.readyState === "open") dc.send(JSON.stringify(ev)); }

/** Голосовая сессия (speak или dialog). */
async function openVoice(purpose) {
  const withMic = purpose === "dialog";
  let micStream = null;
  if (withMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch {
      throw new Error("Нет доступа к микрофону. Разреши микрофон для этого сайта в настройках Safari.");
    }
  }
  setSending(+1, "📤 Подключение к OpenAI…");
  let tok;
  try {
    tok = await api("/api/realtime/token", { purpose, transport: "webrtc", context: state.lastContext || undefined });
  } catch (e) { micStream?.getTracks().forEach((t) => t.stop()); setSending(-1); throw e; }

  const s = {
    purpose, tok, micStream, usage: [], startedAt: Date.now(), closed: false,
    assistantSpeaking: false, pendingText: "", onResponseDone: null, stopWatch: null, timer: null, dc: null, pc: null,
  };
  try {
    const conn = await connectWebRTC({
      secret: tok.clientSecret,
      callsUrl: `${OPENAI}/realtime/calls`,
      micStream,
      onEvent: (ev) => onVoiceEvent(s, ev),
    });
    Object.assign(s, conn);
  } catch (e) { micStream?.getTracks().forEach((t) => t.stop()); setSending(-1); throw e; }
  setSending(-1);

  state.audioEl.srcObject = s.remote;
  state.audioEl.play?.().catch(() => {});
  // Защита от эха: пока ассистент говорит, микрофон приглушён, чтобы его голос не попал в распознавание.
  s.stopWatch = watchLevel(s.remote, (speaking) => {
    s.assistantSpeaking = speaking;
    if (s.micStream) s.micStream.getAudioTracks().forEach((t) => (t.enabled = !speaking));
    if (withMic) setMic(true, speaking ? "приглушён, пока говорит помощник" : "слушаю");
  });
  if (withMic) { setMic(true, "слушаю"); setSending(+1, "📤 Звук идёт в OpenAI"); }

  const maxMs = (tok.maxSessionSeconds ?? 600) * 1000;
  s.timer = setInterval(() => {
    const left = Math.max(0, maxMs - (Date.now() - s.startedAt));
    if (purpose === "dialog") $("sessionTimer").textContent = `осталось ${Math.ceil(left / 60000)} мин`;
    if (left <= 0) {
      closeVoice(s);
      showMessage("Сессия закончилась по лимиту времени. Нажми ещё раз, чтобы продолжить.", "warn");
    }
  }, 1000);
  return s;
}

function onVoiceEvent(s, ev) {
  switch (ev.type) {
    case "response.created":
      s.responding = true;
      break;
    case "response.done": {
      s.responding = false;
      if (ev.response?.usage) {
        s.usage.push(ev.response.usage);
        reportVoice(s, false);
      }
      if (ev.response?.status === "failed") {
        showMessage(`OpenAI не смог ответить: ${esc(ev.response?.status_details?.error?.message ?? "")}`, "err");
      }
      s.onResponseDone?.(ev);
      break;
    }
    case "response.output_audio_transcript.done":
      if (ev.transcript) {
        state.lastSpoken = ev.transcript;
        if (s.purpose === "dialog") addLine("Помощник", ev.transcript);
      }
      break;
    case "conversation.item.input_audio_transcription.completed": {
      const t = (ev.transcript ?? "").trim();
      if (!t) break;
      addLine("Ты", t, true);
      if (/^стоп[.!]?$/i.test(t)) stopSpeaking(s);
      break;
    }
    case "response.function_call_arguments.done":
      if (ev.name === "search_web") runSearchTool(s, ev);
      break;
    case "error":
      showMessage(`Ошибка голоса: ${esc(ev.error?.message ?? "неизвестно")}`, "err");
      break;
    case "_connection_lost":
      showMessage("Связь с OpenAI прервалась. Проверь интернет и нажми кнопку ещё раз.", "err");
      closeVoice(s);
      break;
  }
}

/** Голосовая просьба «найди в интернете…» → /api/search → ответ модели + ссылки на экране. */
async function runSearchTool(s, ev) {
  let output;
  try {
    const { query } = JSON.parse(ev.arguments || "{}");
    setSending(+1, "📤 Поиск через OpenAI…");
    const r = await api("/api/search", { query });
    showSources(r);
    output = { status: "ok", answer_ru: r.answer_ru, sources_count: r.sources.length };
  } catch (e) {
    output = { status: "error", message: e.message };
  } finally {
    setSending(-1);
  }
  send(s.dc, { type: "conversation.item.create", item: { type: "function_call_output", call_id: ev.call_id, output: JSON.stringify(output) } });
  send(s.dc, { type: "response.create" });
}

function showSources(r) {
  const links = r.sources.filter((x) => /^https?:\/\//i.test(x.url)).map((x) => {
    let host = x.url;
    try { host = new URL(x.url).host; } catch { /* оставляем как есть */ }
    return `<li><a href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.title)}</a> <span class="muted">${esc(host)}</span></li>`;
  }).join("");
  $("resultBody").innerHTML = `<h3>🔎 ${esc(r.query)}</h3><p>${esc(r.answer_ru)}</p><p><b>Источники:</b></p><ul class="terms">${links}</ul>`;
  $("preview").removeAttribute("src");
  $("result").classList.remove("hidden");
}

function stopSpeaking(s) {
  if (!s || s.closed) return;
  // Отменяем только идущий ответ: иначе OpenAI вернёт ошибку «нет активного ответа».
  if (s.responding) { send(s.dc, { type: "response.cancel" }); s.responding = false; }
  if (s.assistantSpeaking) send(s.dc, { type: "output_audio_buffer.clear" });
}

async function reportVoice(s, final) {
  try {
    await api("/api/usage/report", {
      reservationId: s.tok.reservationId, kind: "voice", final, realtimeUsage: s.usage,
    });
  } catch { /* учёт — не критично для пользователя */ }
}

function closeVoice(s) {
  if (!s || s.closed) return;
  s.closed = true;
  clearInterval(s.timer);
  s.stopWatch?.();
  s.micStream?.getTracks().forEach((t) => t.stop());
  try { s.dc?.close(); s.pc?.close(); } catch { /* ignore */ }
  if (s.purpose === "dialog") { setMic(false); setSending(-1); $("btnAsk").classList.remove("active"); hideSession(); }
  if (state.speaker === s) state.speaker = null;
  if (state.dialog === s) state.dialog = null;
  reportVoice(s, true);
  refreshUsage();
}

// ---------- «Прочитать вслух» ----------
let speakerIdle = null;
async function getSpeaker() {
  if (state.speaker && !state.speaker.closed) return state.speaker;
  state.speaker = await openVoice("speak");
  return state.speaker;
}

/** Озвучить текст. mode: verbatim | slower | shorter | simpler */
async function speak(text, mode = "verbatim") {
  if (!text) return;
  const s = await getSpeaker();
  clearTimeout(speakerIdle);
  const instructions = {
    verbatim: undefined,
    slower: "Прочитай этот текст по-русски дословно, но заметно медленнее, с паузами между фразами.",
    shorter: "Перескажи этот текст по-русски очень коротко, в 1–2 предложениях. Ничего не выдумывай.",
    simpler: "Объясни этот текст по-русски ещё проще, как младшему школьнику, с бытовым примером. Ничего не выдумывай. Не больше 5 предложений.",
  }[mode];
  stopSpeaking(s);
  send(s.dc, {
    type: "conversation.item.create",
    item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
  });
  send(s.dc, { type: "response.create", response: instructions ? { instructions } : {} });
  if (mode === "verbatim" || mode === "slower") state.lastSpoken = text;
  // Закрываем «динамик» через 2 минуты тишины, чтобы не держать соединение зря.
  speakerIdle = setTimeout(() => closeVoice(s), 120_000);
}

// ---------- «Перевести текст» / «Объяснить» по фото ----------
async function fileToDataUrl(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  const img = bmp ?? await new Promise((res, rej) => {
    const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file);
  });
  const w = img.width, h = img.height;
  const k = Math.min(1, MAX_IMAGE_SIDE / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.85);
}

async function handlePhoto(file, mode) {
  if (!file) return;
  unlockAudio();
  clearMessage();
  const dataUrl = await fileToDataUrl(file);
  $("preview").src = dataUrl;
  $("resultBody").innerHTML = `<p class="muted">${mode === "translate" ? "Читаю и перевожу…" : "Разбираю задание…"}</p>`;
  $("result").classList.remove("hidden");
  setSending(+1, "📤 Фото отправляется в OpenAI…");
  let data;
  try {
    data = await api("/api/vision", { mode, image: dataUrl });
  } catch (e) {
    $("resultBody").innerHTML = `<p class="err">${esc(e.message)}</p>`;
    return;
  } finally {
    setSending(-1);
  }
  // Исходное фото никуда не сохраняется: оно есть только в памяти этой страницы (превью)
  // и пропадает при следующем снимке или закрытии страницы.
  renderResult(mode, data.result, data);
  state.lastContext = [data.result.english_text, data.result.russian_text, data.result.spoken_ru].filter(Boolean).join("\n");
  try { await speak(data.result.spoken_ru); }
  catch (e) { showMessage(`Не удалось озвучить: ${esc(e.message)}`, "err"); }
  refreshUsage();
}

function renderResult(mode, r, meta) {
  const statusText = {
    ok: '<span class="ok">✓ Текст прочитан полностью</span>',
    partial: '<span class="warn">⚠ Часть текста не читается</span>',
    unreadable: '<span class="err">✗ Текст не читается</span>',
    no_text: '<span class="err">✗ Английского текста не найдено</span>',
  }[r.status] ?? "";
  let html = `<p>${statusText}</p>`;
  if (r.advice_ru) html += `<p class="warn">📸 ${esc(r.advice_ru)}</p>`;
  if (mode === "translate") {
    if (r.russian_text) html += `<h3>Перевод</h3><p class="ru">${esc(r.russian_text)}</p>`;
  } else {
    if (r.topic_ru) html += `<h3>${esc(r.topic_ru)}</h3>`;
    if (r.steps_ru?.length) html += `<ol>${r.steps_ru.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>`;
    if (r.example_ru) html += `<p><b>Пример:</b> ${esc(r.example_ru)}</p>`;
    if (r.terms?.length) html += `<p><b>Термины:</b></p><ul class="terms">${r.terms.map((t) => `<li><b>${esc(t.en)}</b> — ${esc(t.ru)}</li>`).join("")}</ul>`;
  }
  if (r.english_text) html += `<details><summary>Английский оригинал</summary><p class="en">${esc(r.english_text)}</p></details>`;
  html += `<p class="muted">Модель ${esc(meta.model)} · ${(meta.latencyMs / 1000).toFixed(1)} с · $${meta.costUsd.toFixed(4)}</p>`;
  $("resultBody").innerHTML = html;
}

// ---------- «Задать вопрос» ----------
function addLine(who, text, me = false) {
  const box = $("transcript");
  box.classList.remove("hidden");
  const p = document.createElement("p");
  p.className = "line" + (me ? " me" : "");
  p.innerHTML = `<b>${esc(who)}:</b> ${esc(text)}`;
  box.appendChild(p);
  p.scrollIntoView({ block: "nearest" });
}

function showSession(title, withVoiceToggle = false) {
  $("sessionTitle").textContent = title;
  $("sessionTimer").textContent = "";
  $("voiceOutRow").classList.toggle("hidden", !withVoiceToggle);
  $("sessionBox").classList.remove("hidden");
}
function hideSession() { $("sessionBox").classList.add("hidden"); }

async function toggleDialog() {
  unlockAudio();
  if (state.dialog) { closeVoice(state.dialog); return; }
  stopAll();
  clearMessage();
  try {
    showSession("🎙️ Разговор с учителем — говори по-русски");
    state.dialog = await openVoice("dialog");
    $("btnAsk").classList.add("active");
    $("transcript").innerHTML = "";
  } catch (e) {
    hideSession();
    showMessage(esc(e.message), "err");
  }
}

// ---------- «Перевод речи» ----------
async function toggleInterpret() {
  unlockAudio();
  if (state.interpret) { closeInterpret(); return; }
  stopAll();
  clearMessage();
  let micStream;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch {
    showMessage("Нет доступа к микрофону. Разреши микрофон для этого сайта в настройках Safari.", "err");
    return;
  }
  const s = { micStream, startedAt: Date.now(), closed: false, lineEl: null, timer: null, stopWatch: null };
  state.interpret = s;
  showSession("🌐 Перевод речи: английский → русский", true);
  $("transcript").innerHTML = '<p class="muted">Перевод идёт фрагментами, с задержкой в несколько секунд — это не синхронный перевод.</p>';
  $("transcript").classList.remove("hidden");
  setSending(+1, "📤 Подключение к OpenAI…");
  try {
    s.tok = await api("/api/translate/token", {});
    Object.assign(s, await connectWebRTC({
      secret: s.tok.clientSecret,
      callsUrl: `${OPENAI}/realtime/translations/calls`,
      micStream,
      onEvent: (ev) => onInterpretEvent(s, ev),
    }));
  } catch (e) {
    setSending(-1);
    closeInterpret();
    showMessage(esc(e.message), "err");
    return;
  }
  setSending(-1);
  setSending(+1, "📤 Звук идёт в OpenAI");
  setMic(true, "слушаю английскую речь");
  $("btnInterpret").classList.add("active");
  state.audioEl.srcObject = s.remote;
  state.audioEl.muted = !$("voiceOut").checked;
  s.stopWatch = watchLevel(s.remote, (speaking) => {
    // Если перевод озвучивается — глушим микрофон на время озвучки (защита от эха).
    const gate = speaking && $("voiceOut").checked;
    s.micStream.getAudioTracks().forEach((t) => (t.enabled = !gate));
    setMic(true, gate ? "приглушён на время озвучки" : "слушаю английскую речь");
  });
  const maxMs = (s.tok.maxSessionSeconds ?? 600) * 1000;
  s.timer = setInterval(() => {
    const left = Math.max(0, maxMs - (Date.now() - s.startedAt));
    $("sessionTimer").textContent = `осталось ${Math.ceil(left / 60000)} мин`;
    if (left <= 0) { closeInterpret(); showMessage("Перевод остановлен по лимиту времени.", "warn"); }
  }, 1000);
}

function onInterpretEvent(s, ev) {
  if (ev.type === "session.output_transcript.delta") {
    if (!s.lineEl) {
      s.lineEl = document.createElement("p");
      s.lineEl.className = "line";
      $("transcript").appendChild(s.lineEl);
    }
    s.lineEl.textContent += ev.delta ?? "";
    if (/[.!?…]\s*$/.test(s.lineEl.textContent)) s.lineEl = null;
    s.lineEl?.scrollIntoView({ block: "nearest" });
  } else if (ev.type === "session.output_transcript.done") {
    s.lineEl = null;
  } else if (ev.type === "error") {
    showMessage(`Ошибка перевода: ${esc(ev.error?.message ?? "")}`, "err");
  } else if (ev.type === "_connection_lost") {
    showMessage("Связь с OpenAI прервалась. Нажми «Перевод речи» ещё раз.", "err");
    closeInterpret();
  }
}

function closeInterpret() {
  const s = state.interpret;
  if (!s || s.closed) return;
  s.closed = true;
  state.interpret = null;
  clearInterval(s.timer);
  s.stopWatch?.();
  s.micStream?.getTracks().forEach((t) => t.stop());
  try { s.dc?.close(); s.pc?.close(); } catch { /* ignore */ }
  if (state.audioEl) state.audioEl.muted = false;
  setMic(false);
  if (s.tok) setSending(-1);
  $("btnInterpret").classList.remove("active");
  hideSession();
  if (s.tok) {
    api("/api/usage/report", {
      reservationId: s.tok.reservationId, kind: "translate", final: true,
      seconds: Math.round((Date.now() - s.startedAt) / 1000),
    }).catch(() => {}).finally(refreshUsage);
  }
}

// ---------- «Стоп» и команды ----------
function stopAll() {
  stopSpeaking(state.speaker);
  stopSpeaking(state.dialog);
  if (state.dialog) closeVoice(state.dialog);
  closeInterpret();
}

async function command(cmd) {
  unlockAudio();
  clearMessage();
  try {
    if (state.dialog) {
      // В разговоре команды понимает сама модель (см. инструкции на сервере).
      const word = { repeat: "Повтори", slower: "Медленнее", shorter: "Короче", simpler: "Объясни проще" }[cmd];
      stopSpeaking(state.dialog);
      send(state.dialog.dc, { type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text: word }] } });
      send(state.dialog.dc, { type: "response.create" });
      addLine("Ты", word, true);
      return;
    }
    if (!state.lastSpoken) { showMessage("Пока нечего повторять — сначала переведи текст или задай вопрос.", "muted"); return; }
    const mode = { repeat: "verbatim", slower: "slower", shorter: "shorter", simpler: "simpler" }[cmd];
    await speak(state.lastSpoken, mode);
  } catch (e) {
    showMessage(esc(e.message), "err");
  }
}

// ---------- Расходы ----------
async function refreshUsage() {
  if (!state.token) { $("usage").textContent = "Укажи код доступа в настройках."; return; }
  try {
    const u = await api("/api/usage");
    $("usage").innerHTML =
      `Сегодня: <b>$${u.today.totalUsd.toFixed(3)}</b> из $${u.limits.dailyUsd} ` +
      `(из них забронировано под открытые сессии $${u.today.reservedUsd.toFixed(3)})<br>` +
      `Этот месяц: <b>$${u.thisMonth.totalUsd.toFixed(3)}</b> из $${u.limits.monthlyUsd}`;
    $("limDay").value = u.limits.dailyUsd;
    $("limMonth").value = u.limits.monthlyUsd;
    $("limSession").value = u.limits.maxSessionMinutes;
  } catch (e) {
    $("usage").innerHTML = `<span class="err">${esc(e.message)}</span>`;
  }
}

// ---------- Привязка кнопок ----------
$("photoTranslate").addEventListener("change", (e) => { handlePhoto(e.target.files[0], "translate"); e.target.value = ""; });
$("photoExplain").addEventListener("change", (e) => { handlePhoto(e.target.files[0], "explain"); e.target.value = ""; });
for (const id of ["photoTranslate", "photoExplain"]) {
  document.querySelector(`label[for=${id}]`).addEventListener("click", unlockAudio);
}
$("btnAsk").addEventListener("click", toggleDialog);
$("btnInterpret").addEventListener("click", toggleInterpret);
$("btnStop").addEventListener("click", () => { stopAll(); clearMessage(); });
document.querySelectorAll("[data-cmd]").forEach((b) => b.addEventListener("click", () => command(b.dataset.cmd)));
$("voiceOut").addEventListener("change", () => { if (state.audioEl && state.interpret) state.audioEl.muted = !$("voiceOut").checked; });
$("saveToken").addEventListener("click", async () => {
  const value = $("appToken").value.trim();
  if (/^sk-/.test(value)) {
    // Ключ OpenAI в телефон попадать не должен — не сохраняем его.
    $("appToken").value = "";
    showMessage("Это ключ OpenAI (начинается с sk-), а здесь нужен APP_TOKEN — твой пароль для сервера. Ключ OpenAI вводится только на сервере. Поле очищено.", "err");
    return;
  }
  state.token = value;
  safeSet("appToken", state.token);
  showMessage("Проверяю код…", "muted");
  try {
    await api("/api/usage");
    showMessage("Код доступа верный ✓", "ok");
  } catch (e) {
    showMessage(esc(e.message), "err");
  }
  refreshUsage();
});
$("saveLimits").addEventListener("click", async () => {
  try {
    await api("/api/settings", {
      dailyUsd: Number($("limDay").value), monthlyUsd: Number($("limMonth").value),
      maxSessionMinutes: Number($("limSession").value),
    }, "PUT");
    refreshUsage();
    showMessage("Лимиты сохранены.", "ok");
  } catch (e) { showMessage(esc(e.message), "err"); }
});

$("appToken").value = state.token;
setNet();
setMic(false);
refreshUsage();
if (!state.token) $("settingsBox").open = true;
