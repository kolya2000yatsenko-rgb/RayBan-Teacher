import AVFoundation
import Foundation

/// Режимы звука. Выбраны по документации DAT («Microphones and speakers») и примерам Meta:
/// - `.speakOnly`     — только вывод в очки по A2DP (высокое качество), микрофон выключен.
/// - `.conversation`  — разговор: микрофон очков по HFP (он «вырезает» чужие голоса и фокусируется
///                      на голосе владельца) + голос ответа в очки; включено эхоподавление iOS.
/// - `.interpret`     — перевод речи: слушаем МИКРОФОНОМ ТЕЛЕФОНА (микрофон очков по HFP
///                      подавляет чужую речь — голос учителя почти не слышен), перевод звучит
///                      в очках по A2DP. Так советует пример Meta BirdSpotter: `.allowBluetoothA2DP`
///                      без `.allowBluetoothHFP`.
enum AudioMode { case speakOnly, conversation, interpret }

/// Один AVAudioEngine: проигрывает PCM16 24 кГц из OpenAI и (по запросу) снимает микрофон.
final class AudioIO {
  static let sampleRate: Double = 24_000

  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sampleRate, channels: 1, interleaved: false)!
  private let micFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true)!
  private var converter: AVAudioConverter?
  private let lock = NSLock()
  private var pendingBuffers = 0
  private var micOn = false
  private var mode: AudioMode = .speakOnly

  /// true, пока звучит ответ. Вызывается на главном потоке.
  var onSpeakingChanged: ((Bool) -> Void)?
  /// Защита от эха: пока звучит ответ, в OpenAI вместо микрофона уходит тишина.
  var gateMicWhileSpeaking = true
  private(set) var isSpeaking = false

  init() {
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: playFormat)
    NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      // Звонок и т.п. — iOS останавливает движок. После окончания — пробуем продолжить.
      guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
      try? self?.engine.start()
    }
  }

  // MARK: Маршрут

  func configure(_ mode: AudioMode) throws {
    self.mode = mode
    let s = AVAudioSession.sharedInstance()
    do {
      switch mode {
      case .speakOnly:
        try s.setCategory(.playback, mode: .spokenAudio, options: [])
      case .conversation:
        try s.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP])
        if let glasses = s.availableInputs?.first(where: { $0.portType == .bluetoothHFP }) {
          try s.setPreferredInput(glasses)
        }
      case .interpret:
        try s.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothA2DP])
        if let builtIn = s.availableInputs?.first(where: { $0.portType == .builtInMic }) {
          try s.setPreferredInput(builtIn)
        }
      }
      try s.setActive(true, options: [])
    } catch {
      throw TeacherError.audio("Не удалось настроить звук: \(error.localizedDescription)")
    }
    if !engine.isRunning {
      engine.prepare()
      do { try engine.start() } catch { throw TeacherError.audio("Звук не запустился: \(error.localizedDescription)") }
    }
    if !player.isPlaying { player.play() }
  }

  /// Куда сейчас идёт звук и откуда микрофон — для индикатора и проверки «звук в очках».
  var routeDescription: String {
    let r = AVAudioSession.sharedInstance().currentRoute
    let out = r.outputs.map { "\($0.portName) (\(Self.portName($0.portType)))" }.joined(separator: ", ")
    let inp = r.inputs.map { "\($0.portName) (\(Self.portName($0.portType)))" }.joined(separator: ", ")
    return "Звук: \(out.isEmpty ? "—" : out)" + (inp.isEmpty ? "" : " · Микрофон: \(inp)")
  }

  var outputIsGlasses: Bool {
    AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .bluetoothA2DP || $0.portType == .bluetoothHFP }
  }

  private static func portName(_ p: AVAudioSession.Port) -> String {
    switch p {
    case .bluetoothA2DP: return "Bluetooth A2DP"
    case .bluetoothHFP: return "Bluetooth HFP"
    case .builtInMic: return "микрофон телефона"
    case .builtInSpeaker: return "динамик телефона"
    case .builtInReceiver: return "разговорный динамик"
    default: return p.rawValue
    }
  }

  // MARK: Воспроизведение

  /// PCM16 little-endian 24 кГц моно (формат ответа OpenAI Realtime).
  func play(pcm16 data: Data) {
    let frames = data.count / 2
    guard frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(frames)) else { return }
    buf.frameLength = AVAudioFrameCount(frames)
    let out = buf.floatChannelData![0]
    data.withUnsafeBytes { raw in
      let s = raw.bindMemory(to: Int16.self)
      for i in 0..<frames { out[i] = Float(Int16(littleEndian: s[i])) / 32768 }
    }
    lock.withLock { pendingBuffers += 1 }
    setSpeaking(true)
    player.scheduleBuffer(buf) { [weak self] in
      guard let self else { return }
      let left = self.lock.withLock { () -> Int in self.pendingBuffers -= 1; return self.pendingBuffers }
      if left <= 0 {
        // Небольшая пауза, чтобы «хвост» звука не попал в микрофон.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
          if self.lock.withLock({ self.pendingBuffers }) <= 0 { self.setSpeaking(false) }
        }
      }
    }
    if !player.isPlaying { player.play() }
  }

  /// «Стоп»: сразу оборвать звук.
  func stopPlayback() {
    player.stop()
    lock.withLock { pendingBuffers = 0 }
    setSpeaking(false)
    player.play()
  }

  private func setSpeaking(_ v: Bool) {
    DispatchQueue.main.async {
      guard self.isSpeaking != v else { return }
      self.isSpeaking = v
      self.onSpeakingChanged?(v)
    }
  }

  // MARK: Микрофон

  /// Запускает микрофон; onChunk получает PCM16 24 кГц моно кусками ~100 мс.
  func startMic(onChunk: @escaping (Data) -> Void) throws {
    guard !micOn else { return }
    let input = engine.inputNode
    if mode == .conversation { try? input.setVoiceProcessingEnabled(true) } // эхоподавление iOS
    let inFormat = input.outputFormat(forBus: 0)
    guard inFormat.sampleRate > 0, let conv = AVAudioConverter(from: inFormat, to: micFormat) else {
      throw TeacherError.audio("Микрофон недоступен. Проверь разрешение: Настройки iPhone → Учитель → Микрофон.")
    }
    converter = conv
    input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(inFormat.sampleRate / 10), format: inFormat) { [weak self] buffer, _ in
      guard let self, let data = self.convert(buffer) else { return }
      let gated = self.gateMicWhileSpeaking && self.lock.withLock({ self.pendingBuffers > 0 })
      onChunk(gated ? Data(count: data.count) : data)
    }
    micOn = true
    if !engine.isRunning { try engine.start() }
  }

  func stopMic() {
    guard micOn else { return }
    engine.inputNode.removeTap(onBus: 0)
    try? engine.inputNode.setVoiceProcessingEnabled(false)
    micOn = false
  }

  private func convert(_ buffer: AVAudioPCMBuffer) -> Data? {
    guard let converter else { return nil }
    let ratio = micFormat.sampleRate / buffer.format.sampleRate
    let cap = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
    guard let out = AVAudioPCMBuffer(pcmFormat: micFormat, frameCapacity: cap) else { return nil }
    var supplied = false
    var err: NSError?
    converter.convert(to: out, error: &err) { _, status in
      if supplied { status.pointee = .noDataNow; return nil }
      supplied = true
      status.pointee = .haveData
      return buffer
    }
    guard err == nil, out.frameLength > 0, let p = out.int16ChannelData?[0] else { return nil }
    return Data(bytes: p, count: Int(out.frameLength) * 2)
  }

  func shutdown() {
    stopMic()
    stopPlayback()
    engine.stop()
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
  }
}
