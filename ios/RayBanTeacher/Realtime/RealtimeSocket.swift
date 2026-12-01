import Foundation

/// WebSocket к OpenAI Realtime с ВРЕМЕННЫМ ключом от нашего сервера.
/// OpenAI для мобильных рекомендует WebRTC; здесь выбран WebSocket, потому что он не требует
/// сторонней WebRTC-библиотеки и даёт полный контроль над маршрутом звука (микрофон очков / телефона,
/// вывод в очки), а это главное для этого приложения. Документация явно разрешает временные ключи
/// для мобильных клиентов.
final class RealtimeSocket: NSObject, URLSessionWebSocketDelegate {
  enum Kind { case voice, translate }

  private var task: URLSessionWebSocketTask?
  private lazy var session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
  private let onEvent: ([String: Any]) -> Void
  private let onClose: (String?) -> Void
  private var opened: CheckedContinuation<Void, Error>?
  private(set) var isOpen = false

  init(onEvent: @escaping ([String: Any]) -> Void, onClose: @escaping (String?) -> Void) {
    self.onEvent = onEvent
    self.onClose = onClose
  }

  func connect(kind: Kind, model: String, clientSecret: String) async throws {
    let path = kind == .translate ? "realtime/translations" : "realtime"
    var req = URLRequest(url: URL(string: "wss://api.openai.com/v1/\(path)?model=\(model)")!)
    req.setValue("Bearer \(clientSecret)", forHTTPHeaderField: "Authorization")
    let t = session.webSocketTask(with: req)
    task = t
    try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
      opened = c
      t.resume()
      receive()
    }
  }

  func send(_ event: [String: Any]) {
    guard isOpen, let data = try? JSONSerialization.data(withJSONObject: event),
          let text = String(data: data, encoding: .utf8) else { return }
    task?.send(.string(text)) { _ in }
  }

  func close() {
    isOpen = false
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
  }

  private func receive() {
    task?.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let msg):
        var data: Data?
        switch msg {
        case .string(let s): data = s.data(using: .utf8)
        case .data(let d): data = d
        @unknown default: break
        }
        if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
          DispatchQueue.main.async { self.onEvent(obj) }
        }
        self.receive()
      case .failure(let error):
        self.finish(error: "Связь с OpenAI прервалась: \(error.localizedDescription)")
      }
    }
  }

  private func finish(error: String?) {
    let wasOpen = isOpen
    isOpen = false
    if let c = opened {
      opened = nil
      c.resume(throwing: TeacherError.server(error ?? "Не удалось подключиться к OpenAI."))
      return
    }
    if wasOpen { DispatchQueue.main.async { self.onClose(error) } }
  }

  // MARK: URLSessionWebSocketDelegate

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    isOpen = true
    opened?.resume()
    opened = nil
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    let why = reason.flatMap { String(data: $0, encoding: .utf8) }
    finish(error: closeCode == .normalClosure ? nil : "OpenAI закрыл соединение\(why.map { ": \($0)" } ?? "").")
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error { finish(error: "Нет связи с OpenAI: \(error.localizedDescription)") }
  }
}
