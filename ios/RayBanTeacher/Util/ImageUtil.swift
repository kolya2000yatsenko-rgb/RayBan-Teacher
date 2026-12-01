import UIKit

enum ImageUtil {
  /// Уменьшает фото до 2048 px по длинной стороне и кодирует в JPEG.
  /// Мелкий текст учебника на 2048 px ещё читается, а запрос остаётся быстрым и дешёвым.
  static func preparedJPEG(_ data: Data, maxSide: CGFloat = 2048) -> Data? {
    guard let image = UIImage(data: data) else { return nil }
    return preparedJPEG(image, maxSide: maxSide)
  }

  static func preparedJPEG(_ image: UIImage, maxSide: CGFloat = 2048) -> Data? {
    let size = image.size
    let scale = min(1, maxSide / max(size.width, size.height))
    let target = CGSize(width: floor(size.width * scale), height: floor(size.height * scale))
    let format = UIGraphicsImageRendererFormat.default()
    format.scale = 1
    let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in
      image.draw(in: CGRect(origin: .zero, size: target)) // учитывает ориентацию снимка
    }
    return resized.jpegData(compressionQuality: 0.85)
  }
}
