import MWDATCore
import SwiftUI

@main
struct RayBanTeacherApp: App {
  @State private var model: AppModel
  @Environment(\.scenePhase) private var phase

  init() {
    // SDK читает словарь MWDAT из Info.plist. Ошибка здесь = неправильный Info.plist.
    do { try Wearables.configure() } catch { print("Wearables.configure failed: \(error)") }
    _model = State(initialValue: AppModel())
  }

  var body: some Scene {
    WindowGroup {
      ContentView()
        .environment(model)
        .onOpenURL { url in
          // Возврат из Meta AI после регистрации и запроса разрешений.
          Task { _ = try? await Wearables.shared.handleUrl(url) }
        }
        .onChange(of: phase) { _, p in
          if p == .background { model.didEnterBackground() }
          if p == .active { Task { await model.refreshUsage() } }
        }
    }
  }
}
