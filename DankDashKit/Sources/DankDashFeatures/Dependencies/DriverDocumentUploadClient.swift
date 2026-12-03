import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork

/// Uploads one onboarding document to the private bucket:
///
///   1. `POST /v1/driver/applications/document-uploads`
///      `{ kind, contentType, contentLength }` → `{ uploadUrl, key, expiresAt }`
///   2. `PUT uploadUrl` with the file bytes, `Content-Type` and the signed
///      `Content-Length`.
///
/// Returns the object `key`, which the application submission carries as
/// `storageKey`. Only the server's 2xx on the PUT counts as uploaded.
public struct DriverDocumentUploadClient: Sendable {
  public var upload: @Sendable (
    _ slot: DocumentSlot,
    _ fileURL: URL,
    _ mimeType: String,
    _ sizeBytes: Int
  ) async throws -> String

  public init(
    upload: @Sendable @escaping (
      _ slot: DocumentSlot,
      _ fileURL: URL,
      _ mimeType: String,
      _ sizeBytes: Int
    ) async throws -> String
  ) {
    self.upload = upload
  }
}

/// Typed failures of the document upload.
public enum DriverDocumentUploadError: Error, Sendable, Equatable {
  /// The server only takes JPEG, PNG and PDF.
  case unsupportedContentType(String)
  /// Over the 10 MiB ceiling, or empty.
  case invalidSize(Int)
  /// The presign response carried something other than an https URL.
  case invalidUploadURL
  /// The bytes on disk don't match the size the URL was signed for.
  case sizeMismatch(expected: Int, actual: Int)
  /// The storage endpoint refused the PUT.
  case uploadRejected(status: Int)
  case unimplemented(String)
}

public extension DriverDocumentUploadClient {
  /// Production binding. `storageSession` performs the PUT: a plain
  /// session, never the APIClient, so the bearer token is not sent to the
  /// storage host.
  static func live(
    apiClient: APIClient,
    storageSession: URLSessionProtocol = URLSession(configuration: .ephemeral)
  ) -> DriverDocumentUploadClient {
    DriverDocumentUploadClient { slot, fileURL, mimeType, sizeBytes in
      let contentType = mimeType.lowercased()
      try DriverDocumentUploadClient.validate(contentType: contentType, sizeBytes: sizeBytes)
      let data = try Data(contentsOf: fileURL)
      guard data.count == sizeBytes else {
        throw DriverDocumentUploadError.sizeMismatch(expected: sizeBytes, actual: data.count)
      }

      let presigned = try await apiClient.send(
        DriverOnboardingEndpoints.createDocumentUpload(
          body: DriverDocumentUploadRequestDTO(slot: slot, contentType: contentType, contentLength: sizeBytes)
        )
      )
      guard let uploadURL = URL(string: presigned.uploadUrl), uploadURL.scheme?.lowercased() == "https" else {
        throw DriverDocumentUploadError.invalidUploadURL
      }

      var request = URLRequest(url: uploadURL)
      request.httpMethod = "PUT"
      request.setValue(contentType, forHTTPHeaderField: "Content-Type")
      request.setValue(String(sizeBytes), forHTTPHeaderField: "Content-Length")
      request.httpBody = data
      let result: (Data, URLResponse)
      do {
        result = try await storageSession.data(for: request)
      } catch {
        throw APIError.transport(error)
      }
      guard let http = result.1 as? HTTPURLResponse else {
        throw DriverDocumentUploadError.uploadRejected(status: -1)
      }
      guard (200..<300).contains(http.statusCode) else {
        throw DriverDocumentUploadError.uploadRejected(status: http.statusCode)
      }
      return presigned.key
    }
  }

  /// Client-side mirror of the server's limits, so an unsupported file
  /// fails before any request.
  static func validate(contentType: String, sizeBytes: Int) throws {
    guard DriverDocumentUploadRequestDTO.allowedContentTypes.contains(contentType) else {
      throw DriverDocumentUploadError.unsupportedContentType(contentType)
    }
    guard sizeBytes > 0, sizeBytes <= DriverDocumentUploadRequestDTO.maxContentLength else {
      throw DriverDocumentUploadError.invalidSize(sizeBytes)
    }
  }

  static let unimplemented = DriverDocumentUploadClient { _, _, _, _ in
    throw DriverDocumentUploadError.unimplemented("upload")
  }
}

private enum DriverDocumentUploadClientKey: DependencyKey {
  static let liveValue: DriverDocumentUploadClient = .unimplemented
  static let testValue: DriverDocumentUploadClient = .unimplemented
}

public extension DependencyValues {
  var driverDocumentUploadClient: DriverDocumentUploadClient {
    get { self[DriverDocumentUploadClientKey.self] }
    set { self[DriverDocumentUploadClientKey.self] = newValue }
  }
}
