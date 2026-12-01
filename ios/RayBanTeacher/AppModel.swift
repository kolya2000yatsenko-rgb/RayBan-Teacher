import Foundation
import Observation
import UIKit

/// Состояние и логика приложения «Учитель».
@Observable
@MainActor
final class AppModel {
  enum PhotoMode: String { case translate, explain }
  enum Mic: Equatable { case off, listening(String), muted(String) }
  struct Line: Identifiable { let id = UUID(); let who: String; var text: String; let mine: Bool }

  // Настройки
  var serverURL: String { didSet { UserDefaults.standard.set(serverURL, forKey: "serverURL") } }
  var appToken: String { didSet { Keychain.set("appToken", appToken) } }
  /// ТЕСТОВЫЙ РЕЖИМ: снимок камерой телефона вместо очков.
  var testPhoneCamera: Bool { didSet { UserDefaults.standard.set(testPhoneCamera, forKey: "testPhoneCamera") } }
  var interpretVoiceOut: Bool { didSet { UserDefaults.standard.set(interpretVoiceOut, forKey: "interpretVoiceOut") } }

  // Состояние для экрана
  var busy: String?
  var sendingToOpenAI: String?
  var mic: Mic = .off
  var message: (text: String, isError: Bool)?
  var lastResult: VisionResponse?
  var searchResult: SearchResponse?
  /// «Кнопка очков → перевод»: фото, снятое кнопкой на очках, сразу переводится.
  var glassesButtonMode = false
  var lastPhotoWasTest = false
  var transcript: [Line] = []
  var activeMode: String?
  var sessionSecondsLeft: Int?
  var usage: UsageSummary?
  var route: String = ""

  let glasses = GlassesCamera()
  @ObservationIgnored let audio = AudioIO()

  // Голосовые сессии
  @ObservationIgnored private var speaker: VoiceSession?
  @ObservationIgnored private var dialog: VoiceSession?
  @ObservationIgnored private var interpret: VoiceSession?
  @ObservationIgnored private var lastSpokenText = ""
  @ObservationIgnored private var lastSpokenAudio = Data()
  @ObservationIgnored private var lastContext = ""
  @ObservationIgnored private var speakerIdleTask: Task<Void, Never>?
  /// true, если сервер работает на OpenAI и озвучка идёт через Realtime.
  @ObservationIgnored private var useRealtimeSpeech = false

  init() {
    let d = UserDefaults.standard
    let fromPlist = Bundle.main.object(forInfoDictionaryKey: "TeacherServerURL") as? String ?? ""
    serverURL = d.string(forKey: "serverURL") ?? fromPlist
    appToken = Keychain.get("appToken") ?? ""
    testPhoneCamera = d.bool(forKey: "testPhoneCamera")
    interpretVoiceOut = d.object(forKey: "interpretVoiceOut") as? Bool ?? true
    audio.onSpeakingChanged = { [weak self] speaking in self?.onSpeakingChanged(speaking) }
    // Фото, которое приложение не запрашивало, = нажата кнопка камеры на очках
    // (по документации DAT на iOS такие фото приходят в тот же photoDataPublisher).
    glasses.onUnrequestedPhoto = { [weak self] data in
      guard let self, self.glassesButtonMode, self.busy == nil else { return }
      Task { await self.runPhoto(.translate, glassesData: data) }
    }
  }

  private var api: ServerAPI? {
    guard let url = URL(string: serverURL.trimmingCharacters(in: .whitespaces)), url.scheme == "https" || url.host == "127.0.0.1" else { return nil }
    return ServerAPI(baseURL: url, appToken: appToken)
  }

  private func requireAPI() throws -> ServerAPI {
    guard let api else { throw TeacherError.config("Укажи адрес сервера в Настройках (https://…workers.dev).") }
    return api
  }

  func show(_ error: Error) { message = ((error as? LocalizedError)?.errorDescription ?? error.localizedDescription, true) }
  func info(_ text: String) { message = (text, false) }

  // MARK: - «Перевести текст» / «Объяснить»

  /// Снимок очками (или, в тестовом режиме, переданный снимок с камеры телефона) → OpenAI → голос.
  func runPhoto(_ mode: PhotoMode, phonePhoto: UIImage? = nil, glassesData: Data? = nil) async {
    message = nil
    do {
      let api = try requireAPI()
      let jpeg: Data
      if let phonePhoto {
        lastPhotoWasTest = true
        guard let j = ImageUtil.preparedJPEG(phonePhoto) else { throw TeacherError.glasses("Не удалось обработать фото.") }
        jpeg = j
      } else {
        lastPhotoWasTest = false
        let raw: Data
        if let glassesData { raw = glassesData } else {
          busy = "Снимаю очками…"
          raw = try await glasses.capturePhoto()
        }
        guard let j = ImageUtil.preparedJPEG(raw) else { throw TeacherError.glasses("Фото с очков не удалось прочитать.") }
        jpeg = j
      }
      busy = mode == .translate ? "Читаю и перевожу…" : "Разбираю задание…"
      sendingToOpenAI = "Фото отправляется в OpenAI"
      defer { sendingToOpenAI = nil; busy = nil }
      let r = try await api.vision(mode: mode.rawValue, jpeg: jpeg)
      // Исходное фото дальше не используется и нигде не сохраняется.
      lastResult = r
      lastContext = [r.result.english_text, r.result.russian_text ?? "", r.result.spoken_ru].joined(separator: "\n")
      busy = nil
      try await speak(r.result.spoken_ru)
      await refreshUsage()
    } catch {
      busy = nil
      show(error)
    }
  }

  // MARK: - «Ищи»

  /// Поиск в интернете через OpenAI web_search. Ответ озвучивается, ссылки — на экране.
  func runSearch(_ query: String) async {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return }
    message = nil
    do {
      let api = try requireAPI()
      busy = "Ищу в интернете…"
      sendingToOpenAI = "Запрос отправляется в OpenAI (поиск)"
      defer { busy = nil; sendingToOpenAI = nil }
      let r = try await api.search(q)
      searchResult = r
      busy = nil
      try await speak(r.answer_ru)
      await refreshUsage()
    } catch {
      busy = nil
      show(error)
    }
  }

  // MARK: - Кнопка очков

  func setGlassesButtonMode(_ on: Bool) async {
    if !on { glassesButtonMode = false; glasses.disarmButton(); return }
    message = nil
    do {
      busy = "Подключаюсь к очкам…"
      defer { busy = nil }
      try await glasses.armButton()
      glassesButtonMode = true
      info("Нажми кнопку камеры на очках — снимок сразу переведётся. Работает, пока приложение держит связь с очками.")
    } catch {
      glassesButtonMode = false
      show(error)
    }
  }

  // MARK: - Голос «прочитать вслух»

  enum SpeakStyle { case verbatim, slower, shorter, simpler }

  func speak(_ text: String, style: SpeakStyle = .verbatim) async throws {
    guard !text.isEmpty else { return }
    try audio.configure(dialog == nil && interpret == nil ? .speakOnly : .conversation)
    route = audio.routeDescription
    // 1) Готовый звук с сервера (Gemini TTS). 2) Если сервер на OpenAI — голос через Realtime.
    if !useRealtimeSpeech {
      do {
        let styleName: String
        switch style {
        case .verbatim: styleName = "verbatim"
        case .slower: styleName = "slower"
        case .shorter: styleName = "shorter"
        case .simpler: styleName = "simpler"
        }
        busy = "Готовлю голос…"
        sendingToOpenAI = "Текст отправляется в Gemini для озвучки"
        defer { busy = nil; sendingToOpenAI = nil }
        let r = try await requireAPI().speech(text, style: styleName)
        audio.stopPlayback()
        audio.play(pcm16: r.pcm)
        if style == .verbatim || style == .slower { lastSpokenText = text } else { lastSpokenText = r.text }
        lastSpokenAudio = r.pcm
        return
      } catch TeacherError.notSupported {
        useRealtimeSpeech = true
      }
    }
    let s = try await speakerSession()
    let instructions: String? = {
      switch style {
      case .verbatim: return nil
      case .slower: return "Прочитай этот текст по-русски дословно, но заметно медленнее, с паузами между фразами."
      case .shorter: return "Перескажи этот текст по-русски очень коротко, в 1–2 предложениях. Ничего не выдумывай."
      case .simpler: return "Объясни этот текст по-русски ещё проще, как младшему школьнику, с бытовым примером. Не больше 5 предложений. Ничего не выдумывай."
      }
    }()
    audio.stopPlayback()
    s.cancelResponse()
    s.socket.send(["type": "conversation.item.create",
                   "item": ["type": "message", "role": "user", "content": [["type": "input_text", "text": text]]]])
    var response: [String: Any] = [:]
    if let instructions { response["instructions"] = instructions }
    s.socket.send(["type": "response.create", "response": response])
    if style == .verbatim { lastSpokenText = text }
    // Соединение «динамика» закрывается через 2 минуты без запросов.
    speakerIdleTask?.cancel()
    speakerIdleTask = Task { [weak self] in
      try? await Task.sleep(for: .seconds(120))
      guard !Task.isCancelled else { return }
      self?.close(.speaker)
    }
  }

  private func speakerSession() async throws -> VoiceSession {
    if let s = speaker, s.socket.isOpen { return s }
    let api = try requireAPI()
    sendingToOpenAI = "Подключение голоса к OpenAI"
    defer { sendingToOpenAI = nil }
    let tok = try await api.voiceToken(purpose: "speak", context: nil)
    let s = VoiceSession(token: tok, api: api)
    s.socket = RealtimeSocket(onEvent: { [weak self, weak s] ev in
      guard let self, let s else { return }
      self.onVoiceEvent(ev, session: s)
    }, onClose: { [weak self] err in
      if let err { self?.message = (err, true) }
      self?.close(.speaker)
    })
    try await s.socket.connect(kind: .voice, model: tok.model, clientSecret: tok.clientSecret)
    s.startTimer { [weak self] in self?.close(.speaker) }
    speaker = s
    return s
  }

  // MARK: - «Задать вопрос»

  func toggleDialog() async {
    if dialog != nil { close(.dialog); return }
    stopAll()
    message = nil
    do {
      let api = try requireAPI()
      try audio.configure(.conversation)
      route = audio.routeDescription
      sendingToOpenAI = "Подключение к OpenAI"
      let tok = try await api.voiceToken(purpose: "dialog", context: lastContext, visionTools: !testPhoneCamera)
      let s = VoiceSession(token: tok, api: api)
      s.socket = RealtimeSocket(onEvent: { [weak self, weak s] ev in
        guard let self, let s else { return }
        self.onVoiceEvent(ev, session: s)
      }, onClose: { [weak self] err in
        if let err { self?.message = (err, true) }
        self?.close(.dialog)
      })
      try await s.socket.connect(kind: .voice, model: tok.model, clientSecret: tok.clientSecret)
      dialog = s
      transcript = []
      activeMode = "🎙️ Разговор с учителем — говори по-русски"
      try audio.startMic { [weak s] chunk in
        s?.socket.send(["type": "input_audio_buffer.append", "audio": chunk.base64EncodedString()])
      }
      mic = .listening("слушаю")
      sendingToOpenAI = "Звук идёт в OpenAI"
      s.startTimer(onTick: { [weak self] left in self?.sessionSecondsLeft = left }) { [weak self] in
        self?.close(.dialog)
        self?.info("Разговор остановлен по лимиту времени. Нажми «Задать вопрос», чтобы продолжить.")
      }
    } catch {
      sendingToOpenAI = nil
      close(.dialog)
      show(error)
    }
  }

  // MARK: - «Перевод речи»

  func toggleInterpret() async {
    if interpret != nil { close(.interpret); return }
    stopAll()
    message = nil
    do {
      let api = try requireAPI()
      try audio.configure(.interpret)
      route = audio.routeDescription
      sendingToOpenAI = "Подключение к OpenAI"
      let tok = try await api.translateToken()
      let s = VoiceSession(token: tok, api: api, isTranslate: true)
      s.socket = RealtimeSocket(onEvent: { [weak self, weak s] ev in
        guard let self, let s else { return }
        self.onInterpretEvent(ev, session: s)
      }, onClose: { [weak self] err in
        if let err { self?.message = (err, true) }
        self?.close(.interpret)
      })
      try await s.socket.connect(kind: .translate, model: tok.model, clientSecret: tok.clientSecret)
      s.socket.send(["type": "session.update", "session": ["audio": ["output": ["language": "ru"]]]])
      interpret = s
      transcript = [Line(who: "", text: "Перевод идёт фрагментами, с задержкой в несколько секунд — это не синхронный перевод.", mine: true)]
      activeMode = "🌐 Перевод речи: английский → русский"
      audio.gateMicWhileSpeaking = interpretVoiceOut
      try audio.startMic { [weak s] chunk in
        s?.socket.send(["type": "session.input_audio_buffer.append", "audio": chunk.base64EncodedString()])
      }
      mic = .listening("микрофон телефона, слушаю английскую речь")
      sendingToOpenAI = "Звук идёт в OpenAI"
      s.startTimer(onTick: { [weak self] left in self?.sessionSecondsLeft = left }) { [weak self] in
        self?.close(.interpret)
        self?.info("Перевод остановлен по лимиту времени.")
      }
    } catch {
      sendingToOpenAI = nil
      close(.interpret)
      show(error)
    }
  }

  // MARK: - Команды и «Стоп»

  func command(_ style: SpeakStyle) async {
    message = nil
    if let d = dialog {
      let word: String
      switch style {
      case .verbatim: word = "Повтори"
      case .slower: word = "Медленнее"
      case .shorter: word = "Короче"
      case .simpler: word = "Объясни проще"
      }
      audio.stopPlayback()
      d.cancelResponse()
      d.socket.send(["type": "conversation.item.create",
                     "item": ["type": "message", "role": "user", "content": [["type": "input_text", "text": word]]]])
      d.socket.send(["type": "response.create"])
      transcript.append(Line(who: "Ты", text: word, mine: true))
      return
    }
    if style == .verbatim, !lastSpokenAudio.isEmpty {
      // «Повтори» без интернета и без денег: проигрываем сохранённый в памяти звук.
      do { try audio.configure(.speakOnly) } catch { show(error); return }
      audio.stopPlayback()
      audio.play(pcm16: lastSpokenAudio)
      return
    }
    guard !lastSpokenText.isEmpty else { info("Пока нечего повторять — сначала переведи текст или задай вопрос."); return }
    do { try await speak(lastSpokenText, style: style) } catch { show(error) }
  }

  func stopAll() {
    audio.stopPlayback()
    speaker?.cancelResponse()
    close(.dialog)
    close(.interpret)
    busy = nil
  }

  // MARK: - События OpenAI

  private func onVoiceEvent(_ ev: [String: Any], session s: VoiceSession) {
    guard let type = ev["type"] as? String else { return }
    switch type {
    case "response.output_audio.delta":
      if let b64 = ev["delta"] as? String, let pcm = Data(base64Encoded: b64) {
        audio.play(pcm16: pcm)
        s.currentAudio.append(pcm)
      }
    case "response.output_audio_transcript.done":
      if let t = ev["transcript"] as? String, !t.isEmpty {
        if s === dialog { transcript.append(Line(who: "Учитель", text: t, mine: false)) }
        lastSpokenText = t
      }
    case "conversation.item.input_audio_transcription.completed":
      let t = (ev["transcript"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !t.isEmpty else { break }
      transcript.append(Line(who: "Ты", text: t, mine: true))
      if t.lowercased().trimmingCharacters(in: .punctuationCharacters) == "стоп" {
        audio.stopPlayback()
        s.cancelResponse()
      }
    case "response.created":
      s.responding = true
    case "response.function_call_arguments.done":
      handleToolCall(ev, session: s)
    case "response.done":
      s.responding = false
      if let resp = ev["response"] as? [String: Any] {
        if let u = resp["usage"] as? [String: Any] {
          s.usage.append(u)
          Task { await s.api.reportVoice(reservationId: s.token.reservationId, usage: s.usage, final: false) }
        }
        if (resp["status"] as? String) == "failed" { message = ("OpenAI не смог ответить. Попробуй ещё раз.", true) }
      }
      if !s.currentAudio.isEmpty { lastSpokenAudio = s.currentAudio }
      s.currentAudio = Data()
    case "error":
      let m = (ev["error"] as? [String: Any])?["message"] as? String ?? "неизвестно"
      message = ("Ошибка голоса: \(m)", true)
    default:
      break
    }
  }

  /// Голосовая просьба «переведи/объясни, что я вижу» → снимок очками → ответ модели.
  private func handleToolCall(_ ev: [String: Any], session s: VoiceSession) {
    guard let name = ev["name"] as? String, let callId = ev["call_id"] as? String else { return }
    if name == "search_web" {
      let args = (ev["arguments"] as? String).flatMap { $0.data(using: .utf8) }
        .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
      let query = args?["query"] as? String ?? ""
      Task {
        var output: [String: Any]
        do {
          busy = "Ищу в интернете…"
          sendingToOpenAI = "Запрос отправляется в OpenAI (поиск)"
          let r = try await s.api.search(query)
          searchResult = r
          output = ["status": "ok", "answer_ru": r.answer_ru, "sources_count": r.sources.count]
        } catch {
          output = ["status": "error", "message": (error as? LocalizedError)?.errorDescription ?? "Поиск не удался."]
        }
        busy = nil
        sendingToOpenAI = "Звук идёт в OpenAI"
        let json = (try? JSONSerialization.data(withJSONObject: output)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        s.socket.send(["type": "conversation.item.create",
                       "item": ["type": "function_call_output", "call_id": callId, "output": json]])
        s.socket.send(["type": "response.create"])
      }
      return
    }
    let mode: PhotoMode = name == "look_and_explain" ? .explain : .translate
    Task {
      var output: [String: Any]
      do {
        busy = "Снимаю очками…"
        let raw = try await glasses.capturePhoto()
        guard let jpeg = ImageUtil.preparedJPEG(raw) else { throw TeacherError.glasses("Фото с очков не удалось прочитать.") }
        sendingToOpenAI = "Фото отправляется в OpenAI"
        let r = try await s.api.vision(mode: mode.rawValue, jpeg: jpeg)
        sendingToOpenAI = "Звук идёт в OpenAI"
        lastResult = r
        lastPhotoWasTest = false
        output = ["status": r.result.status, "spoken_ru": r.result.spoken_ru, "advice_ru": r.result.advice_ru]
      } catch {
        output = ["status": "error", "advice_ru": (error as? LocalizedError)?.errorDescription ?? "Не получилось сделать снимок."]
      }
      busy = nil
      let json = (try? JSONSerialization.data(withJSONObject: output)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
      s.socket.send(["type": "conversation.item.create",
                     "item": ["type": "function_call_output", "call_id": callId, "output": json]])
      s.socket.send(["type": "response.create"])
    }
  }

  private func onInterpretEvent(_ ev: [String: Any], session s: VoiceSession) {
    guard let type = ev["type"] as? String else { return }
    switch type {
    case "session.output_transcript.delta":
      let d = ev["delta"] as? String ?? ""
      if s.openLine, let last = transcript.indices.last { transcript[last].text += d }
      else { transcript.append(Line(who: "", text: d, mine: false)); s.openLine = true }
      if let last = transcript.last?.text, last.range(of: #"[.!?…]\s*$"#, options: .regularExpression) != nil { s.openLine = false }
    case "session.output_transcript.done":
      s.openLine = false
    case "session.output_audio.delta", "response.output_audio.delta":
      if interpretVoiceOut, let b64 = ev["delta"] as? String, let pcm = Data(base64Encoded: b64) { audio.play(pcm16: pcm) }
    case "error":
      let m = (ev["error"] as? [String: Any])?["message"] as? String ?? "неизвестно"
      message = ("Ошибка перевода: \(m)", true)
    default:
      break
    }
  }

  private func onSpeakingChanged(_ speaking: Bool) {
    guard dialog != nil || interpret != nil else { return }
    if speaking && audio.gateMicWhileSpeaking { mic = .muted("приглушён, пока звучит ответ (защита от эха)") }
    else { mic = .listening(interpret != nil ? "микрофон телефона, слушаю английскую речь" : "слушаю") }
  }

  enum Slot { case speaker, dialog, interpret }

  private func close(_ slot: Slot) {
    let s: VoiceSession?
    switch slot {
    case .speaker: s = speaker; speaker = nil
    case .dialog: s = dialog; dialog = nil
    case .interpret: s = interpret; interpret = nil
    }
    guard let s else { return }
    s.stop()
    if s.usesMic {
      audio.stopMic()
      audio.gateMicWhileSpeaking = true
      mic = .off
      sendingToOpenAI = nil
      activeMode = nil
      sessionSecondsLeft = nil
    }
    let api = s.api, token = s.token, usage = s.usage, seconds = s.elapsedSeconds, isTranslate = s.isTranslate
    Task { [weak self] in
      if isTranslate { await api.reportTranslate(reservationId: token.reservationId, seconds: seconds) }
      else { await api.reportVoice(reservationId: token.reservationId, usage: usage, final: true) }
      await self?.refreshUsage()
    }
  }

  // MARK: - Расходы

  func refreshUsage() async {
    guard let api, !appToken.isEmpty else { return }
    usage = try? await api.usage()
  }

  func saveLimits(_ l: Limits) async {
    do { try await requireAPI().saveLimits(l); await refreshUsage(); info("Лимиты сохранены.") }
    catch { show(error) }
  }

  /// Приложение ушло в фон.
  func didEnterBackground() {
    // Голос и микрофон продолжают работать в фоне (UIBackgroundModes: audio), пока идёт сессия.
    // Сессия «динамика» без активности закрывается сама.
  }
}

/// Одна голосовая сессия OpenAI (динамик / разговор / перевод).
@MainActor
final class VoiceSession {
  let token: SessionToken
  let api: ServerAPI
  let isTranslate: Bool
  var socket: RealtimeSocket!
  var usage: [[String: Any]] = []
  var currentAudio = Data()
  var openLine = false
  var usesMic = false
  var responding = false

  /// Отменить текущий ответ (только если он идёт — иначе OpenAI вернёт ошибку).
  func cancelResponse() {
    guard responding else { return }
    socket.send(["type": "response.cancel"])
    responding = false
  }
  private let started = Date()
  private var timer: Task<Void, Never>?

  init(token: SessionToken, api: ServerAPI, isTranslate: Bool = false) {
    self.token = token
    self.api = api
    self.isTranslate = isTranslate
  }

  var elapsedSeconds: Int { Int(Date().timeIntervalSince(started)) }

  /// Ограничение длительности сессии (настраивается на сервере, «Расходы»).
  func startTimer(onTick: ((Int) -> Void)? = nil, onExpire: @escaping () -> Void) {
    usesMic = onTick != nil
    let limit = token.maxSessionSeconds
    timer = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        let left = limit - self.elapsedSeconds
        onTick?(max(0, left))
        if left <= 0 { onExpire(); return }
        try? await Task.sleep(for: .seconds(1))
      }
    }
  }

  func stop() {
    timer?.cancel()
    socket?.close()
  }
}
