import Foundation
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import os
import DankDashFeatures

/// Live binding of ``DocumentPickerClient`` (H-21). Wired at boot in
/// `AppEnvironment.prepareDependencies`; DankDashKit only ships the
/// throwing placeholder because the pickers are UIKit view controllers
/// that do not exist on the macOS `swift test` host.
///
/// - `.photoLibrary` presents `PHPickerViewController` (the UIKit
///   counterpart of SwiftUI's `PhotosPicker`; it runs out of process and
///   needs no Photos permission prompt).
/// - `.files` presents `UIDocumentPickerViewController` for PDF and images.
///
/// Either way the picked file is copied into a private staging folder
/// under the app's temporary directory, then ``PickedDocumentNormalizer``
/// turns HEIC/HEIF into JPEG and measures the final size, so the reducer
/// always receives a type and byte count the uploader accepts.
extension DocumentPickerClient {
  static var system: DocumentPickerClient {
    DocumentPickerClient(
      pick: { source in
        let staged = try await SystemDocumentPicker.pickAndStage(source)
        let capturedAt = Date()
        return try await Task.detached(priority: .userInitiated) {
          try PickedDocumentNormalizer.normalize(fileURL: staged, capturedAt: capturedAt)
        }.value
      }
    )
  }
}

/// Presents the right picker on the main actor and resolves with a staged
/// copy of the chosen file. Cancellation throws `.cancelled`; nothing to
/// present from throws `.unavailable`.
@MainActor
private enum SystemDocumentPicker {
  static func pickAndStage(_ source: DocumentPickerSource) async throws -> URL {
    guard let presenter = topViewController() else {
      throw DocumentPickerClientError.unavailable
    }
    switch source {
    case .photoLibrary:
      return try await PhotoLibraryPickerCoordinator().pick(presentingFrom: presenter)
    case .files:
      return try await FilesPickerCoordinator().pick(presentingFrom: presenter)
    }
  }

  private static func topViewController() -> UIViewController? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
    guard let window = scene?.windows.first(where: \.isKeyWindow) ?? scene?.windows.first else {
      return nil
    }
    var top = window.rootViewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }
}

// MARK: - Photos

/// Bridges `PHPickerViewControllerDelegate` to `async`. The picker holds
/// its delegate weakly; the awaiting `pick` frame keeps this alive.
@MainActor
private final class PhotoLibraryPickerCoordinator: NSObject, PHPickerViewControllerDelegate {
  private var continuation: CheckedContinuation<URL, any Error>?

  func pick(presentingFrom presenter: UIViewController) async throws -> URL {
    var configuration = PHPickerConfiguration()
    configuration.filter = .images
    configuration.selectionLimit = 1
    configuration.preferredAssetRepresentationMode = .current
    let picker = PHPickerViewController(configuration: configuration)
    picker.delegate = self
    return try await withCheckedThrowingContinuation { continuation in
      self.continuation = continuation
      presenter.present(picker, animated: true)
    }
  }

  nonisolated func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    let provider = results.first?.itemProvider
    Task { @MainActor in
      picker.dismiss(animated: true)
      guard let provider else {
        self.finish(.failure(DocumentPickerClientError.cancelled))
        return
      }
      do {
        let staged = try await PickedFileStaging.stageImage(from: provider)
        self.finish(.success(staged))
      } catch {
        self.finish(.failure(error))
      }
    }
  }

  private func finish(_ result: Result<URL, any Error>) {
    guard let continuation else { return }
    self.continuation = nil
    continuation.resume(with: result)
  }
}

// MARK: - Files

@MainActor
private final class FilesPickerCoordinator: NSObject, UIDocumentPickerDelegate {
  private var continuation: CheckedContinuation<URL, any Error>?

  func pick(presentingFrom presenter: UIViewController) async throws -> URL {
    let picker = UIDocumentPickerViewController(
      forOpeningContentTypes: [.pdf, .jpeg, .png, .heic, .heif],
      asCopy: true
    )
    picker.allowsMultipleSelection = false
    picker.delegate = self
    return try await withCheckedThrowingContinuation { continuation in
      self.continuation = continuation
      presenter.present(picker, animated: true)
    }
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    guard let url = urls.first else {
      finish(.failure(DocumentPickerClientError.cancelled))
      return
    }
    // `asCopy: true` already put the file in our sandbox; move it into the
    // staging folder so every picked file has one owner and one cleanup.
    finish(Result { try PickedFileStaging.stage(url, move: true) })
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(.failure(DocumentPickerClientError.cancelled))
  }

  private func finish(_ result: Result<URL, any Error>) {
    guard let continuation else { return }
    self.continuation = nil
    continuation.resume(with: result)
  }
}

// MARK: - Staging

/// Private, file-protected staging folder under the temporary directory
/// (never backed up). `DocumentDraftStore.saveDocument` copies from here
/// into the draft; the OS purges the temporary directory.
private enum PickedFileStaging {
  nonisolated private static let log = Logger(subsystem: "com.dankdash", category: "DocumentPicker")

  nonisolated static func directory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent("PickedDocuments", isDirectory: true)
    try FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.complete]
    )
    return directory
  }

  /// Copies (or moves) `source` to a fresh staging file, keeping its
  /// extension so the normalizer can tell the type.
  nonisolated static func stage(_ source: URL, move: Bool) throws -> URL {
    let destination = try directory()
      .appendingPathComponent(UUID().uuidString.lowercased())
      .appendingPathExtension(source.pathExtension.lowercased())
    do {
      if move {
        try FileManager.default.moveItem(at: source, to: destination)
      } else {
        try FileManager.default.copyItem(at: source, to: destination)
      }
    } catch {
      log.error("staging the picked file failed: \(error.localizedDescription, privacy: .public)")
      throw DocumentPickerClientError.underlying("could not read the picked file")
    }
    return destination
  }

  /// Loads the image file the Photos picker returned. The provider's file
  /// is deleted when the callback returns, so it is copied inside it.
  nonisolated static func stageImage(from provider: NSItemProvider) async throws -> URL {
    guard let type = provider.registeredContentTypes.first(where: { $0.conforms(to: .image) }) else {
      throw DocumentPickerClientError.unsupportedType(
        provider.registeredContentTypes.first?.identifier ?? "unknown"
      )
    }
    return try await withCheckedThrowingContinuation { continuation in
      _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
        guard let url else {
          log.error(
            "loading the picked photo failed: \(error?.localizedDescription ?? "no file", privacy: .public)"
          )
          continuation.resume(throwing: DocumentPickerClientError.underlying("could not load the photo"))
          return
        }
        continuation.resume(with: Result { try stage(url, move: false) })
      }
    }
  }
}
