import SwiftUI

struct SettingsView: View {
  @Environment(AppModel.self) private var model
  @Environment(\.dismiss) private var dismiss
  @State private var limits = Limits(dailyUsd: 2, monthlyUsd: 20, maxSessionMinutes: 10)

  var body: some View {
    @Bindable var model = model
    NavigationStack {
      Form {
        Section("Очки") {
          Text(model.glasses.statusText)
          Button("Подключить очки (откроется Meta AI)") { Task { await model.glasses.register() } }
          Button("Отключить очки от приложения", role: .destructive) { Task { await model.glasses.unregister() } }
          Toggle("Тестовый режим: камера телефона", isOn: $model.testPhoneCamera)
          Text("Включай, только если очки недоступны. Это не работа с очками: снимок делает телефон.")
            .font(.caption).foregroundStyle(.secondary)
        }

        Section("Диагностика очков") {
          ForEach(model.glasses.diagnostics, id: \.self) { line in
            Text(line).font(.caption.monospaced())
          }
          Button("Обновить диагностику") { model.glasses.refreshDiagnostics() }
          Text("Нужно: связь=connected, совместимость=Compatible. Если иначе — пришли скриншот этого раздела.")
            .font(.caption).foregroundStyle(.secondary)
        }

        Section("Сервер") {
          TextField("https://rayban-teacher….workers.dev", text: $model.serverURL)
            .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
          SecureField("Код доступа (APP_TOKEN)", text: $model.appToken)
          if model.appToken.hasPrefix("sk-") {
            Text("Это ключ OpenAI, а не код доступа. Сотри его: ключ OpenAI вводится только на сервере.")
              .font(.caption).foregroundStyle(.red)
          }
          Text("APP_TOKEN — пароль, который ты сам придумал для сервера. Ключ OpenAI (sk-…) в телефон не вводится — он хранится только на сервере. Код доступа хранится в Keychain.")
            .font(.caption).foregroundStyle(.secondary)
        }

        Section("Расходы и лимиты") {
          if let u = model.usage {
            LabeledContent("Сегодня", value: String(format: "$%.3f из $%.2f", u.today.totalUsd, u.limits.dailyUsd))
            LabeledContent("Этот месяц", value: String(format: "$%.3f из $%.2f", u.thisMonth.totalUsd, u.limits.monthlyUsd))
            if u.today.reservedUsd > 0 {
              Text(String(format: "Из них $%.3f забронировано под открытые голосовые сессии — уточнится после их завершения.", u.today.reservedUsd))
                .font(.caption).foregroundStyle(.secondary)
            }
          } else {
            Text("Нет данных — проверь адрес сервера и код доступа.").foregroundStyle(.secondary)
          }
          Stepper(value: $limits.dailyUsd, in: 0...50, step: 0.5) { Text(String(format: "Лимит в день: $%.2f", limits.dailyUsd)) }
          Stepper(value: $limits.monthlyUsd, in: 0...500, step: 5) { Text(String(format: "Лимит в месяц: $%.0f", limits.monthlyUsd)) }
          Stepper(value: $limits.maxSessionMinutes, in: 1...60) { Text("Макс. длина голосовой сессии: \(limits.maxSessionMinutes) мин") }
          Button("Сохранить лимиты") { Task { await model.saveLimits(limits) } }
        }

        Section("Приватность") {
          Text("Камера очков включается только по нажатию «Перевести текст» / «Объяснить» или по твоей голосовой просьбе в режиме «Задать вопрос». Микрофон — только в режимах «Задать вопрос» и «Перевод речи». Фото и звук не сохраняются; в OpenAI они уходят только когда на экране горит синий значок отправки.")
            .font(.footnote)
        }
      }
      .navigationTitle("Настройки")
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Готово") { dismiss() } } }
      .task {
        await model.refreshUsage()
        if let l = model.usage?.limits { limits = l }
      }
    }
  }
}
