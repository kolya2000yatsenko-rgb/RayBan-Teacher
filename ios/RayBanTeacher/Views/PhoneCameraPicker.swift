import SwiftUI
import UIKit

/// ТЕСТОВЫЙ РЕЖИМ: снимок камерой телефона, когда очки недоступны.
/// Это не интеграция с очками — на экране это явно подписано.
struct PhoneCameraPicker: UIViewControllerRepresentable {
  let onImage: (UIImage?) -> Void

  func makeUIViewController(context: Context) -> UIImagePickerController {
    let p = UIImagePickerController()
    p.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
    p.delegate = context.coordinator
    return p
  }

  func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}

  func makeCoordinator() -> Coordinator { Coordinator(onImage: onImage) }

  final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
    let onImage: (UIImage?) -> Void
    init(onImage: @escaping (UIImage?) -> Void) { self.onImage = onImage }

    func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
      onImage(info[.originalImage] as? UIImage) // в галерею не сохраняется
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { onImage(nil) }
  }
}
