import Foundation

/// Ошибки с понятным текстом по-русски — именно он показывается пользователю.
enum TeacherError: LocalizedError {
  case offline
  case server(String)
  case glasses(String)
  case audio(String)
  case config(String)
  /// Сервер не поддерживает функцию с текущим провайдером ИИ (HTTP 501).
  case notSupported(String)

  var errorDescription: String? {
    switch self {
    case .offline: return "Нет интернета. Подключись к Wi-Fi или мобильным данным."
    case .server(let m), .glasses(let m), .audio(let m), .config(let m), .notSupported(let m): return m
    }
  }
}

// MARK: - Ответы сервера

struct Term: Decodable, Hashable { let en: String; let ru: String }

struct VisionResult: Decodable {
  let status: String               // ok | partial | unreadable | no_text
  let english_text: String
  let spoken_ru: String
  let advice_ru: String
  let russian_text: String?        // режим «Перевести текст»
  let unreadable_parts: [String]?
  let topic_ru: String?            // режим «Объяснить»
  let terms: [Term]?
  let steps_ru: [String]?
  let example_ru: String?
}

struct VisionResponse: Decodable {
  let mode: String
  let result: VisionResult
  let costUsd: Double
  let latencyMs: Int
  let model: String
}

struct SearchSource: Decodable, Hashable { let title: String; let url: String }

struct SearchResponse: Decodable {
  let query: String
  let answer_ru: String
  let sources: [SearchSource]
  let costUsd: Double
  let latencyMs: Int
  let model: String
}

struct SpeechResponse: Decodable {
  let text: String
  let pcm16: String      // base64, PCM16 моно 24 кГц
  let model: String
  let latencyMs: Int
}

struct SessionToken: Decodable {
  let clientSecret: String
  let model: String
  let reservationId: String
  let maxSessionSeconds: Int
}

struct Ledger: Decodable { let spentUsd: Double; let reservedUsd: Double; let totalUsd: Double; let requests: Int }
struct Limits: Codable { var dailyUsd: Double; var monthlyUsd: Double; var maxSessionMinutes: Int }
struct UsageSummary: Decodable { let day: String; let limits: Limits; let today: Ledger; let thisMonth: Ledger }

private struct ErrorBody: Decodable { struct E: Decodable { let message: String }; let error: E }

// MARK: - Клиент

/// Клиент нашего сервера (Cloudflare Worker). Постоянного ключа OpenAI в приложении нет.
struct ServerAPI {
  let baseURL: URL
  let appToken: String

  func vision(mode: String, jpeg: Data) async throws -> VisionResponse {
    let dataURL = "data:image/jpeg;base64," + jpeg.base64EncodedString()
    return try await send("/api/vision", body: ["mode": mode, "image": dataURL], timeout: 90)
  }

  /// «Ищи»: сервер обязательно выполняет поиск в интернете; без источников возвращает ошибку.
  func search(_ query: String) async throws -> SearchResponse {
    try await send("/api/search", body: ["query": query], timeout: 90)
  }

  /// Готовая русская речь с сервера (Gemini TTS). style: verbatim | slower | shorter | simpler.
  func speech(_ text: String, style: String) async throws -> (text: String, pcm: Data) {
    let r: SpeechResponse = try await send("/api/tts", body: ["text": text, "style": style], timeout: 90)
    guard let pcm = Data(base64Encoded: r.pcm16) else { throw TeacherError.server("Сервер прислал повреждённый звук.") }
    return (r.text, pcm)
  }

  func voiceToken(purpose: String, context: String?, visionTools: Bool = false) async throws -> SessionToken {
    var body: [String: Any] = ["purpose": purpose, "transport": "websocket", "visionTools": visionTools]
    if let context, !context.isEmpty { body["context"] = context }
    return try await send("/api/realtime/token", body: body)
  }

  func translateToken() async throws -> SessionToken {
    try await send("/api/translate/token", body: [:])
  }

  func usage() async throws -> UsageSummary { try await send("/api/usage", body: nil) }

  func saveLimits(_ l: Limits) async throws {
    let _: [String: Limits] = try await send("/api/settings", body: [
      "dailyUsd": l.dailyUsd, "monthlyUsd": l.monthlyUsd, "maxSessionMinutes": l.maxSessionMinutes,
    ], method: "PUT")
  }

  /// Отчёт о фактическом расходе голосовой сессии (usage из событий `response.done`).
  func reportVoice(reservationId: String, usage: [[String: Any]], final: Bool) async {
    _ = try? await sendRaw("/api/usage/report", body: [
      "reservationId": reservationId, "kind": "voice", "final": final, "realtimeUsage": usage,
    ])
  }

  func reportTranslate(reservationId: String, seconds: Int) async {
    _ = try? await sendRaw("/api/usage/report", body: [
      "reservationId": reservationId, "kind": "translate", "final": true, "seconds": seconds,
    ])
  }

  // MARK: low level

  private func send<T: Decodable>(_ path: String, body: [String: Any]?, method: String? = nil, timeout: TimeInterval = 30) async throws -> T {
    let data = try await sendRaw(path, body: body, method: method, timeout: timeout)
    do { return try JSONDecoder().decode(T.self, from: data) }
    catch { throw TeacherError.server("Сервер прислал непонятный ответ. Обнови сервер и приложение до одной версии.") }
  }

  private func sendRaw(_ path: String, body: [String: Any]?, method: String? = nil, timeout: TimeInterval = 30) async throws -> Data {
    guard !appToken.isEmpty else { throw TeacherError.config("Укажи код доступа к серверу (APP_TOKEN) в Настройках.") }
    guard !appToken.hasPrefix("sk-") else {
      throw TeacherError.config("В поле «Код доступа» вставлен ключ OpenAI. Сюда нужен APP_TOKEN — твой пароль для сервера. Ключ OpenAI хранится только на сервере.")
    }
    var req = URLRequest(url: baseURL.appendingPathComponent(path), timeoutInterval: timeout)
    req.httpMethod = method ?? (body == nil ? "GET" : "POST")
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(appToken, forHTTPHeaderField: "X-App-Token")
    if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }
    let (data, resp): (Data, URLResponse)
    do {
      (data, resp) = try await URLSession.shared.data(for: req)
    } catch let e as URLError {
      switch e.code {
      case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed: throw TeacherError.offline
      case .timedOut: throw TeacherError.server("Сервер долго не отвечает. Попробуй ещё раз.")
      case .cannotFindHost, .cannotConnectToHost: throw TeacherError.config("Сервер не найден. Проверь адрес сервера в Настройках.")
      default: throw TeacherError.server("Не удалось связаться с сервером: \(e.localizedDescription)")
      }
    }
    let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else {
      let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error.message
      if status == 501 { throw TeacherError.notSupported(msg ?? "Функция пока не поддерживается.") }
      throw TeacherError.server(msg ?? "Ошибка сервера (\(status)).")
    }
    return data
  }
}
