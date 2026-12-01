import Foundation
import MWDATCamera
import MWDATCore
import Observation

/// Очки через официальный Meta Wearables Device Access Toolkit 1.1:
/// регистрация в Meta AI → сессия с очками → разрешение на камеру → снимок `camera.photo`.
/// Вызовы взяты из документации DAT 1.1 и официальных примеров Meta (CameraAccess, BirdSpotter).
/// Стандартный снимок (`camera.photo`) в SDK помечен как «dev and beta only» — работает
/// в Developer Mode и на тестовых каналах, но не в публичном релизе.
@Observable
@MainActor
final class GlassesCamera {
  enum Status: Equatable { case notRegistered, registering, noGlasses, ready, connecting, connected }

  private(set) var registration: RegistrationState
  private(set) var deviceCount = 0
  private(set) var sessionState: DeviceSessionState = .idle
  private(set) var transferProgress: Double?
  /// Диагностика: что SDK знает про каждые очки (связь, совместимость, надеты ли).
  private(set) var diagnostics: [String] = []
  var lastError: String?
  /// Фото пришло, хотя приложение его не просило: значит, нажата кнопка камеры на очках.
  @ObservationIgnored var onUnrequestedPhoto: ((Data) -> Void)?
  /// Режим «кнопка очков»: камера-фото держится запущенной между снимками.
  private(set) var buttonArmed = false

  var status: Status {
    switch registration {
    case .registered:
      if sessionState == .started { return .connected }
      if sessionState == .starting { return .connecting }
      return deviceCount == 0 ? .noGlasses : .ready
    case .registering: return .registering
    default: return .notRegistered
    }
  }

  var statusText: String {
    switch status {
    case .notRegistered: return "Очки не подключены к приложению"
    case .registering: return "Подтверди подключение в приложении Meta AI…"
    case .noGlasses: return "Очки не найдены — включи их и надень"
    case .ready: return "Очки готовы"
    case .connecting: return "Подключаюсь к очкам…"
    case .connected: return "Очки подключены"
    }
  }

  @ObservationIgnored private let wearables: WearablesInterface = Wearables.shared
  @ObservationIgnored private var session: DeviceSession?
  @ObservationIgnored private var camera: Camera?
  @ObservationIgnored private let sessionTokens = ListenerTokenBag()
  @ObservationIgnored private let photoTokens = ListenerTokenBag()
  @ObservationIgnored private var sessionWaiters: [CheckedContinuation<Void, Error>] = []
  @ObservationIgnored private var photoStartWaiter: CheckedContinuation<Void, Error>?
  @ObservationIgnored private var photoWaiter: CheckedContinuation<Data, Error>?
  @ObservationIgnored private var photoState: PhotoState = .stopped
  @ObservationIgnored private var tasks: [Task<Void, Never>] = []

  init() {
    registration = wearables.registrationState
    deviceCount = wearables.devices.count
    tasks.append(Task { [weak self] in
      guard let stream = self?.wearables.registrationStateStream() else { return }
      for await s in stream { self?.registration = s }
    })
    tasks.append(Task { [weak self] in
      guard let stream = self?.wearables.devicesStream() else { return }
      for await d in stream { self?.deviceCount = d.count }
    })
  }

  // MARK: Регистрация

  /// Открывает Meta AI для подтверждения. Возврат — через onOpenURL → Wearables.shared.handleUrl.
  func register() async {
    lastError = nil
    do { try await wearables.startRegistration() }
    catch { lastError = "Не удалось начать подключение очков: \(error.localizedDescription)" }
  }

  func unregister() async {
    do { try await wearables.startUnregistration() }
    catch { lastError = error.localizedDescription }
  }

  // MARK: Снимок

  /// Делает снимок камерой очков и возвращает исходные байты (JPEG/HEIC).
  /// Ничего не сохраняет на диск.
  func capturePhoto() async throws -> Data {
    guard registration == .registered else {
      throw TeacherError.glasses("Очки ещё не подключены к приложению. Нажми «Подключить очки» в Настройках.")
    }
    let session = try await ensureSession()

    // Разрешение на камеру даётся в приложении Meta AI (переход туда и обратно).
    if try await wearables.checkPermissionStatus(.camera) != .granted {
      guard try await wearables.requestPermission(.camera) == .granted else {
        throw TeacherError.glasses("Нет разрешения на камеру очков. Разреши его в приложении Meta AI → Подключения приложений.")
      }
    }

    let photo = try preparePhoto(on: session)
    try await startPhotoIfNeeded(photo)

    guard photoWaiter == nil else { throw TeacherError.glasses("Предыдущий снимок ещё передаётся. Подожди пару секунд.") }
    transferProgress = 0
    defer { transferProgress = nil }
    let data = try await withTimeout(35, message: "Фото с очков не пришло. Проверь, что телефон рядом, и попробуй ещё раз.") {
      try await withCheckedThrowingContinuation { (c: CheckedContinuation<Data, Error>) in
        self.photoWaiter = c
        // Полное разрешение сенсора: мелкий текст учебника читается лучше. Перед отправкой
        // приложение уменьшает снимок до 2048 px.
        photo.capturePhoto(resolution: .full, quality: .high)
      }
    }
    // Освобождаем камеру очков сразу после снимка (экономия батареи, «камера по запросу»),
    // кроме режима «кнопка очков», где она должна ждать следующего нажатия.
    if !buttonArmed { photo.stop() }
    return data
  }

  /// Режим «кнопка очков»: держим сессию и фото-возможность запущенными, чтобы снимки,
  /// сделанные кнопкой камеры на очках, приходили в приложение (документированное поведение DAT на iOS).
  func armButton() async throws {
    guard registration == .registered else {
      throw TeacherError.glasses("Очки ещё не подключены к приложению. Нажми «Подключить очки» в Настройках.")
    }
    let session = try await ensureSession()
    if try await wearables.checkPermissionStatus(.camera) != .granted {
      guard try await wearables.requestPermission(.camera) == .granted else {
        throw TeacherError.glasses("Нет разрешения на камеру очков. Разреши его в приложении Meta AI.")
      }
    }
    let photo = try preparePhoto(on: session)
    try await startPhotoIfNeeded(photo)
    buttonArmed = true
  }

  func disarmButton() {
    buttonArmed = false
    camera?.photo.stop()
  }

  private func startPhotoIfNeeded(_ photo: Photo) async throws {
    guard photoState != .started else { return }
    try await withTimeout(15, message: "Камера очков не запустилась. Сними и надень очки или перезапусти их.") {
      try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
        self.photoStartWaiter = c
        photo.start()
      }
    }
  }

  /// Завершить сессию с очками (кнопка «Стоп» и уход приложения).
  func stop() {
    buttonArmed = false
    camera?.photo.stop()
    session?.stop()
  }

  // MARK: Внутреннее

  private func ensureSession() async throws -> DeviceSession {
    if let session, sessionState == .started { return session }
    if session == nil || sessionState == .stopped {
      // Как в официальном примере Meta BirdSpotter: свойства устройства заполняются
      // асинхронно, поэтому ждём до 10 с, пока очки станут «connected», выбираем
      // надетые подключённые очки и открываем сессию именно с ними.
      var chosen: DeviceIdentifier?
      for _ in 0..<20 {
        refreshDiagnostics()
        chosen = bestDevice()
        if let c = chosen, wearables.deviceForIdentifier(c)?.linkState == .connected { break }
        try? await Task.sleep(for: .milliseconds(500))
      }
      guard let deviceId = chosen else {
        throw TeacherError.glasses("Очки не найдены. Включи очки, раскрой дужки, надень и проверь, что в Meta AI они «подключены».\n" + diagnostics.joined(separator: "\n"))
      }
      if wearables.deviceForIdentifier(deviceId)?.linkState != .connected {
        throw TeacherError.glasses("Очки видны, но не на связи с приложением. Открой Meta AI, дождись «Connected», затем попробуй снова.\n" + diagnostics.joined(separator: "\n"))
      }
      let s: DeviceSession
      do {
        s = try wearables.createSession(deviceSelector: SpecificDeviceSelector(device: deviceId))
      } catch {
        throw TeacherError.glasses(Self.describe(error))
      }
      session = s
      camera = nil
      // Подписываемся ДО start(): издатели не повторяют прошлые события.
      s.statePublisher.listen { [weak self] state in
        Task { @MainActor in self?.onSessionState(state) }
      }.store(in: sessionTokens)
      s.errorPublisher.listen { [weak self] error in
        Task { @MainActor in self?.onSessionError(error) }
      }.store(in: sessionTokens)
      sessionState = .starting
      do { try s.start() } catch { throw TeacherError.glasses(Self.describe(error)) }
    }
    try await withTimeout(20, message: "Очки не отвечают. Проверь, что они включены, надеты и подключены в Meta AI.") {
      try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
        if self.sessionState == .started { c.resume() } else { self.sessionWaiters.append(c) }
      }
    }
    guard let session else { throw TeacherError.glasses("Сессия с очками закрылась.") }
    return session
  }

  /// Обновляет строки диагностики по всем очкам, которые знает SDK.
  func refreshDiagnostics() {
    let ids = wearables.devices
    deviceCount = ids.count
    if ids.isEmpty { diagnostics = ["SDK не видит ни одних очков (список устройств пуст)."]; return }
    diagnostics = ids.map { id in
      guard let d = wearables.deviceForIdentifier(id) else { return "\(id): нет данных" }
      return "\(d.nameOrId()): связь=\(String(describing: d.linkState)), совместимость=\(d.compatibility().displayString), надеты=\(String(describing: d.donState))"
    }
  }

  /// Лучшие очки: подключённые и надетые → подключённые → совместимые → любые.
  private func bestDevice() -> DeviceIdentifier? {
    func rank(_ id: DeviceIdentifier) -> Int {
      guard let d = wearables.deviceForIdentifier(id) else { return 9 }
      if d.linkState == .connected && d.donState == .donned { return 0 }
      if d.linkState == .connected { return 1 }
      if d.compatibility() == .compatible { return 2 }
      return 3
    }
    return wearables.devices.min { rank($0) < rank($1) }
  }

  private func preparePhoto(on session: DeviceSession) throws -> Photo {
    if let camera { return camera.photo }
    // `addCamera` возвращает nil, пока сессия не в состоянии `.started`.
    guard let cam = try session.addCamera(config: StreamConfiguration()) else {
      throw TeacherError.glasses("Камера очков недоступна. Попробуй ещё раз.")
    }
    camera = cam
    photoTokens.clear()
    let photo = cam.photo
    photo.statePublisher.listen { [weak self] state in
      Task { @MainActor in self?.onPhotoState(state) }
    }.store(in: photoTokens)
    photo.photoDataPublisher.listen { [weak self] capture in
      let bytes = capture.imageData
      Task { @MainActor in
        guard let self else { return }
        if let w = self.photoWaiter {
          self.photoWaiter = nil
          w.resume(returning: bytes)
        } else {
          // Фото, которое приложение не запрашивало, — снято кнопкой на очках.
          self.onUnrequestedPhoto?(bytes)
        }
      }
    }.store(in: photoTokens)
    photo.errorPublisher.listen { [weak self] error in
      let message = Self.describe(photoError: error)
      Task { @MainActor in self?.failPhoto(message) }
    }.store(in: photoTokens)
    photo.transferProgressPublisher.listen { [weak self] progress in
      // Как в официальном примере BirdSpotter: bytesReceived / totalBytes.
      let total = Double(progress.totalBytes)
      let fraction = total > 0 ? Double(progress.bytesReceived) / total : 0
      Task { @MainActor in self?.transferProgress = fraction }
    }.store(in: photoTokens)
    return photo
  }

  private func onSessionState(_ state: DeviceSessionState) {
    sessionState = state
    if state == .started {
      sessionWaiters.forEach { $0.resume() }
      sessionWaiters.removeAll()
    } else if state == .stopped {
      let waiters = sessionWaiters
      sessionWaiters.removeAll()
      waiters.forEach { $0.resume(throwing: TeacherError.glasses("Связь с очками прервалась.")) }
      failPhoto("Связь с очками прервалась во время снимка.")
      session = nil
      camera = nil
      photoState = .stopped
      buttonArmed = false
      sessionTokens.clear()
      photoTokens.clear()
    }
  }

  private func onSessionError(_ error: DeviceSessionError) {
    lastError = Self.describe(error)
  }

  private func onPhotoState(_ state: PhotoState) {
    photoState = state
    if state == .started, let w = photoStartWaiter { photoStartWaiter = nil; w.resume() }
    if state == .stopped || state == .stopping { failPhoto("Камера очков остановилась.") }
  }

  private func failPhoto(_ message: String) {
    if let w = photoStartWaiter { photoStartWaiter = nil; w.resume(throwing: TeacherError.glasses(message)) }
    if let w = photoWaiter { photoWaiter = nil; w.resume(throwing: TeacherError.glasses(message)) }
  }

  private func withTimeout<T>(_ seconds: Double, message: String, _ op: @escaping () async throws -> T) async throws -> T {
    let timeout = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .seconds(seconds))
      guard !Task.isCancelled else { return }
      self?.failPhoto(message)
      let waiters = self?.sessionWaiters ?? []
      self?.sessionWaiters.removeAll()
      waiters.forEach { $0.resume(throwing: TeacherError.glasses(message)) }
    }
    defer { timeout.cancel() }
    return try await op()
  }

  nonisolated static func describe(photoError e: PhotoError) -> String {
    switch e {
    case .notReady: return "Камера очков ещё не готова. Попробуй через секунду."
    case .busy: return "Камера очков занята (идёт другая съёмка). Попробуй через пару секунд."
    case .serviceUnavailable: return "Камера очков сейчас недоступна. Перезапусти очки."
    case .permissionDenied: return "Нет разрешения на камеру очков. Разреши его в приложении Meta AI."
    case .deviceHealthCritical: return "Очки перегреты или батарея почти разряжена. Дай им остыть или заряди."
    default: return "Не удалось сделать снимок очками (\(e)). Попробуй ещё раз."
    }
  }

  nonisolated static func describe(_ error: Error) -> String {
    if let e = error as? DeviceSessionError {
      switch e {
      case .notRegistered: return "Приложение не подключено к очкам. Нажми «Подключить очки» в Настройках."
      case .batteryCritical: return "Батарея очков почти разряжена. Заряди очки."
      case .datAppOnTheGlassesUpdateRequired: return "Нужно обновить компонент на очках: открой Meta AI → устройство → обновления."
      case .insufficientSDKVersion: return "Прошивка очков не поддерживает эту версию приложения. Обнови очки в Meta AI."
      default: return "Ошибка связи с очками: \(e)"
      }
    }
    return error.localizedDescription
  }
}
