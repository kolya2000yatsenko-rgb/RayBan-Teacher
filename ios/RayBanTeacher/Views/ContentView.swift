import SwiftUI

struct ContentView: View {
  @Environment(AppModel.self) private var model
  @State private var phoneCameraFor: AppModel.PhotoMode?
  @State private var showSettings = false
  @State private var showSearch = false
  @State private var searchQuery = ""

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if model.testPhoneCamera {
            Label("ТЕСТОВЫЙ РЕЖИМ: снимок делает камера телефона, а не очки", systemImage: "exclamationmark.triangle.fill")
              .font(.subheadline.weight(.semibold))
              .padding(10).frame(maxWidth: .infinity, alignment: .leading)
              .background(Color.yellow.opacity(0.25), in: RoundedRectangle(cornerRadius: 10))
          }
          StatusRow()
          actions
          commands
          glassesButtonToggle
          if let mode = model.activeMode { SessionCard(title: mode) }
          if let m = model.message {
            Text(m.text).foregroundStyle(m.isError ? .red : .primary)
              .padding(10).frame(maxWidth: .infinity, alignment: .leading)
              .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 10))
          }
          if let busy = model.busy { HStack { ProgressView(); Text(busy) } }
          if let r = model.lastResult { ResultCard(response: r, fromTestCamera: model.lastPhotoWasTest) }
          if let sr = model.searchResult { SearchCard(result: sr) }
          if !model.transcript.isEmpty { TranscriptCard(lines: model.transcript) }
        }
        .padding(16)
      }
      .navigationTitle("Учитель")
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Button { showSettings = true } label: { Image(systemName: "gearshape") }
            .accessibilityLabel("Настройки")
        }
      }
      .sheet(isPresented: $showSettings) { SettingsView() }
      .sheet(isPresented: $showSearch) {
        NavigationStack {
          Form {
            Section {
              TextField("Что найти? (можно надиктовать кнопкой микрофона на клавиатуре)", text: $searchQuery, axis: .vertical)
                .lineLimit(2...5)
            } footer: {
              Text("Поиск выполняется в интернете через OpenAI. Короткий ответ прозвучит в очках, ссылки на источники появятся на экране.")
            }
          }
          .navigationTitle("Ищи")
          .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Отмена") { showSearch = false } }
            ToolbarItem(placement: .confirmationAction) {
              Button("Искать") {
                showSearch = false
                let q = searchQuery
                Task { await model.runSearch(q) }
              }
              .disabled(searchQuery.trimmingCharacters(in: .whitespaces).isEmpty)
            }
          }
        }
        .presentationDetents([.medium])
      }
      .fullScreenCover(item: $phoneCameraFor) { mode in
        PhoneCameraPicker { image in
          phoneCameraFor = nil
          if let image { Task { await model.runPhoto(mode, phonePhoto: image) } }
        }
        .ignoresSafeArea()
      }
      .task { await model.refreshUsage() }
    }
  }

  private var actions: some View {
    let columns = [GridItem(.flexible()), GridItem(.flexible())]
    return LazyVGrid(columns: columns, spacing: 10) {
      BigButton(title: "Перевести текст", icon: "text.viewfinder", prominent: true) { photo(.translate) }
        .disabled(model.busy != nil)
      BigButton(title: "Объяснить", icon: "graduationcap", prominent: true) { photo(.explain) }
        .disabled(model.busy != nil)
      BigButton(title: "Чат", icon: "mic", active: model.activeMode?.hasPrefix("🎙️") == true) {
        Task { await model.toggleDialog() }
      }
      BigButton(title: "Ищи", icon: "magnifyingglass") { showSearch = true }
        .disabled(model.busy != nil)
      BigButton(title: "Перевод речи", icon: "globe", active: model.activeMode?.hasPrefix("🌐") == true) {
        Task { await model.toggleInterpret() }
      }
      BigButton(title: "Стоп", icon: "stop.fill", destructive: true) { model.stopAll() }
    }
  }

  private var glassesButtonToggle: some View {
    Toggle(isOn: Binding(get: { model.glassesButtonMode }, set: { on in Task { await model.setGlassesButtonMode(on) } })) {
      VStack(alignment: .leading) {
        Text("Кнопка камеры на очках → перевод")
        Text("Пока включено, снимок кнопкой на очках сразу переводится. Держит связь с очками (расходует батарею).")
          .font(.caption).foregroundStyle(.secondary)
      }
    }
    .disabled(model.testPhoneCamera)
  }

  private var commands: some View {
    HStack {
      Button("Повтори") { Task { await model.command(.verbatim) } }
      Button("Медленнее") { Task { await model.command(.slower) } }
      Button("Короче") { Task { await model.command(.shorter) } }
      Button("Объясни проще") { Task { await model.command(.simpler) } }
    }
    .buttonStyle(.bordered).font(.footnote)
  }

  private func photo(_ mode: AppModel.PhotoMode) {
    if model.testPhoneCamera { phoneCameraFor = mode }
    else { Task { await model.runPhoto(mode) } }
  }
}

extension AppModel.PhotoMode: Identifiable { var id: String { rawValue } }

struct StatusRow: View {
  @Environment(AppModel.self) private var model
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Image(systemName: "eyeglasses")
        Text(model.testPhoneCamera ? "Тест: камера телефона" : model.glasses.statusText)
        if let p = model.glasses.transferProgress { ProgressView(value: p).frame(width: 60) }
      }
      HStack {
        switch model.mic {
        case .off: Label("Микрофон выключен", systemImage: "mic.slash").foregroundStyle(.secondary)
        case .listening(let s): Label("Микрофон включён — \(s)", systemImage: "mic.fill").foregroundStyle(.red)
        case .muted(let s): Label("Микрофон \(s)", systemImage: "mic.badge.xmark").foregroundStyle(.orange)
        }
      }
      if let s = model.sendingToOpenAI {
        Label(s, systemImage: "arrow.up.circle.fill").foregroundStyle(.blue)
      }
      if !model.route.isEmpty { Text(model.route).font(.caption).foregroundStyle(.secondary) }
      if let e = model.glasses.lastError { Text(e).font(.caption).foregroundStyle(.red) }
    }
    .font(.subheadline)
  }
}

struct BigButton: View {
  let title: String
  let icon: String
  var prominent = false
  var active = false
  var destructive = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      VStack(spacing: 6) {
        Image(systemName: icon).font(.title2)
        Text(title).font(.headline).multilineTextAlignment(.center)
      }
      .frame(maxWidth: .infinity, minHeight: 74)
    }
    .buttonStyle(.borderedProminent)
    .tint(destructive ? .red : (prominent ? .accentColor : (active ? .green : .gray)))
  }
}

struct SessionCard: View {
  @Environment(AppModel.self) private var model
  let title: String
  var body: some View {
    @Bindable var model = model
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text(title).font(.headline)
        Spacer()
        if let left = model.sessionSecondsLeft { Text("осталось \(left / 60):\(String(format: "%02d", left % 60))").monospacedDigit().foregroundStyle(.secondary) }
      }
      if title.hasPrefix("🌐") {
        Toggle("Озвучивать перевод в очках", isOn: $model.interpretVoiceOut)
        Text("Пока звучит перевод, микрофон приглушается, чтобы голос помощника не попал обратно в распознавание. Слова, сказанные в этот момент, могут потеряться — для полного текста выключи озвучку и читай субтитры.")
          .font(.caption).foregroundStyle(.secondary)
      }
    }
    .padding(12).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
  }
}

struct ResultCard: View {
  let response: VisionResponse
  let fromTestCamera: Bool
  var r: VisionResult { response.result }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      switch r.status {
      case "ok": Label("Текст прочитан полностью", systemImage: "checkmark.circle").foregroundStyle(.green)
      case "partial": Label("Часть текста не читается", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
      case "no_text": Label("Английского текста не найдено", systemImage: "xmark.circle").foregroundStyle(.red)
      default: Label("Текст не читается", systemImage: "xmark.circle").foregroundStyle(.red)
      }
      if !r.advice_ru.isEmpty { Text("📸 " + r.advice_ru).padding(8).background(Color.yellow.opacity(0.2), in: RoundedRectangle(cornerRadius: 8)) }
      if let ru = r.russian_text, !ru.isEmpty { Text("Перевод").font(.headline); Text(ru).textSelection(.enabled) }
      if let topic = r.topic_ru, !topic.isEmpty { Text(topic).font(.headline) }
      if let steps = r.steps_ru, !steps.isEmpty {
        ForEach(Array(steps.enumerated()), id: \.offset) { i, s in Text("\(i + 1). \(s)") }
      }
      if let ex = r.example_ru, !ex.isEmpty { Text("Пример: ").bold() + Text(ex) }
      if let terms = r.terms, !terms.isEmpty {
        Text("Термины").font(.headline)
        ForEach(terms, id: \.self) { t in Text(t.en).bold() + Text(" — \(t.ru)") }
      }
      if !r.english_text.isEmpty {
        DisclosureGroup("Английский оригинал") { Text(r.english_text).foregroundStyle(.secondary).textSelection(.enabled) }
      }
      Text("\(fromTestCamera ? "Камера телефона (тест)" : "Камера очков") · \(response.model) · \(String(format: "%.1f", Double(response.latencyMs) / 1000)) с · $\(String(format: "%.4f", response.costUsd))")
        .font(.caption).foregroundStyle(.secondary)
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
  }
}

struct TranscriptCard: View {
  let lines: [AppModel.Line]
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(lines) { l in
        (l.who.isEmpty ? Text("") : Text("\(l.who): ").bold()) + Text(l.text)
      }
      .foregroundStyle(.primary)
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
  }
}

struct SearchCard: View {
  let result: SearchResponse
  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Label("Найдено в интернете: «\(result.query)»", systemImage: "magnifyingglass").font(.headline)
      Text(result.answer_ru).textSelection(.enabled)
      Text("Источники").font(.subheadline.bold())
      ForEach(result.sources, id: \.self) { src in
        if let url = URL(string: src.url), url.scheme == "https" || url.scheme == "http" {
          Link(destination: url) {
            VStack(alignment: .leading) {
              Text(src.title).lineLimit(2)
              Text(url.host ?? src.url).font(.caption).foregroundStyle(.secondary)
            }
          }
        }
      }
      Text("\(result.model) · \(String(format: "%.1f", Double(result.latencyMs) / 1000)) с · $\(String(format: "%.4f", result.costUsd))")
        .font(.caption).foregroundStyle(.secondary)
    }
    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
    .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
  }
}
