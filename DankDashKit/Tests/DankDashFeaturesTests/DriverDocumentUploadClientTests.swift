import XCTest
import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork
@testable import DankDashFeatures

/// H-21: the live document uploader. The presign goes through the
/// authenticated APIClient; the PUT goes through a separate storage
/// session so the bearer token never reaches the storage host, and only
/// a 2xx from storage counts as uploaded.
final class DriverDocumentUploadClientTests: XCTestCase {
  private let baseURL = URL(string: "https://api.dankdash.test")!
  private let uploadURLString = "https://storage.dankdash.test/driver-applications/u1/license/abc.jpg?X-Amz-Signature=sig"
  private var fileURL: URL!
  private let fileBytes = Data(repeating: 0xD8, count: 2_048)

  override func setUpWithError() throws {
    try super.setUpWithError()
    fileURL = FileManager.default.temporaryDirectory
      .appendingPathComponent("upload-\(UUID().uuidString).jpg")
    try fileBytes.write(to: fileURL)
  }

  override func tearDownWithError() throws {
    if let fileURL, FileManager.default.fileExists(atPath: fileURL.path) {
      try FileManager.default.removeItem(at: fileURL)
    }
    try super.tearDownWithError()
  }

  func test_live_presignsWithContractBody_thenPutsWithoutBearer_returnsServerKey() async throws {
    let uploadURLString = uploadURLString
    let api = RecordingTransport { request in
      (Self.presignBody(uploadUrl: uploadURLString), Self.response(request, status: 201))
    }
    let storage = RecordingTransport { request in
      (Data(), Self.response(request, status: 200))
    }
    let client = DriverDocumentUploadClient.live(apiClient: makeAPIClient(api), storageSession: storage)

    let key = try await client.upload(.driversLicense, fileURL, "IMAGE/JPEG", fileBytes.count)

    XCTAssertEqual(key, "driver-applications/u1/license/abc.jpg", "the server's key, verbatim")

    let presign = try XCTUnwrap(api.requests.value.first)
    XCTAssertEqual(api.requests.value.count, 1)
    XCTAssertEqual(presign.httpMethod, "POST")
    XCTAssertEqual(presign.url?.path, "/v1/driver/applications/document-uploads")
    XCTAssertEqual(presign.value(forHTTPHeaderField: "Authorization"), "Bearer access.jwt")
    let body = try XCTUnwrap(presign.httpBody)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    XCTAssertEqual(json["kind"] as? String, "license")
    XCTAssertEqual(json["contentType"] as? String, "image/jpeg", "content type is normalized")
    XCTAssertEqual(json["contentLength"] as? Int, fileBytes.count)
    XCTAssertEqual(json.count, 3, "no extra fields on the presign body")

    let put = try XCTUnwrap(storage.requests.value.first)
    XCTAssertEqual(storage.requests.value.count, 1)
    XCTAssertEqual(put.httpMethod, "PUT")
    XCTAssertEqual(put.url?.absoluteString, uploadURLString)
    XCTAssertNil(put.value(forHTTPHeaderField: "Authorization"), "the bearer token must not reach storage")
    XCTAssertEqual(put.value(forHTTPHeaderField: "Content-Type"), "image/jpeg")
    XCTAssertEqual(put.value(forHTTPHeaderField: "Content-Length"), String(fileBytes.count))
    XCTAssertEqual(put.httpBody, fileBytes)
  }

  func test_live_nonHTTPSUploadURL_isRejectedBeforeAnyPut() async throws {
    let api = RecordingTransport { request in
      (Self.presignBody(uploadUrl: "http://storage.dankdash.test/abc.jpg"), Self.response(request, status: 201))
    }
    let storage = RecordingTransport { request in
      (Data(), Self.response(request, status: 200))
    }
    let client = DriverDocumentUploadClient.live(apiClient: makeAPIClient(api), storageSession: storage)

    await assertThrows(DriverDocumentUploadError.invalidUploadURL) {
      _ = try await client.upload(.driversLicense, self.fileURL, "image/jpeg", self.fileBytes.count)
    }
    XCTAssertEqual(storage.requests.value.count, 0, "the file never leaves over plain http")
  }

  func test_live_sizeMismatch_failsBeforeAnyRequest() async throws {
    let uploadURLString = uploadURLString
    let api = RecordingTransport { request in
      (Self.presignBody(uploadUrl: uploadURLString), Self.response(request, status: 201))
    }
    let storage = RecordingTransport { request in
      (Data(), Self.response(request, status: 200))
    }
    let client = DriverDocumentUploadClient.live(apiClient: makeAPIClient(api), storageSession: storage)

    await assertThrows(DriverDocumentUploadError.sizeMismatch(expected: 4_096, actual: fileBytes.count)) {
      _ = try await client.upload(.vehicleInsurance, self.fileURL, "image/jpeg", 4_096)
    }
    XCTAssertEqual(api.requests.value.count, 0)
    XCTAssertEqual(storage.requests.value.count, 0)
  }

  func test_live_unsupportedTypeAndOversize_failBeforeAnyRequest() async throws {
    let uploadURLString = uploadURLString
    let api = RecordingTransport { request in
      (Self.presignBody(uploadUrl: uploadURLString), Self.response(request, status: 201))
    }
    let storage = RecordingTransport { request in
      (Data(), Self.response(request, status: 200))
    }
    let client = DriverDocumentUploadClient.live(apiClient: makeAPIClient(api), storageSession: storage)

    await assertThrows(DriverDocumentUploadError.unsupportedContentType("image/heic")) {
      _ = try await client.upload(.driversLicense, self.fileURL, "image/heic", self.fileBytes.count)
    }
    let oversize = DriverDocumentUploadRequestDTO.maxContentLength + 1
    await assertThrows(DriverDocumentUploadError.invalidSize(oversize)) {
      _ = try await client.upload(.driversLicense, self.fileURL, "image/jpeg", oversize)
    }
    XCTAssertEqual(api.requests.value.count, 0)
    XCTAssertEqual(storage.requests.value.count, 0)
  }

  func test_live_non2xxPut_mapsToUploadRejected() async throws {
    let uploadURLString = uploadURLString
    let api = RecordingTransport { request in
      (Self.presignBody(uploadUrl: uploadURLString), Self.response(request, status: 201))
    }
    let storage = RecordingTransport { request in
      (Data("<Error><Code>SignatureDoesNotMatch</Code></Error>".utf8), Self.response(request, status: 403))
    }
    let client = DriverDocumentUploadClient.live(apiClient: makeAPIClient(api), storageSession: storage)

    await assertThrows(DriverDocumentUploadError.uploadRejected(status: 403)) {
      _ = try await client.upload(.vehicleRegistration, self.fileURL, "image/jpeg", self.fileBytes.count)
    }
    XCTAssertEqual(storage.requests.value.count, 1)
  }

  // MARK: - Helpers

  private func makeAPIClient(_ transport: RecordingTransport) -> APIClient {
    APIClient(
      baseURL: baseURL,
      session: transport,
      interceptor: InMemoryAuthInterceptor(access: "access.jwt", refresh: "refresh.opaque")
    )
  }

  private func assertThrows(
    _ expected: DriverDocumentUploadError,
    file: StaticString = #filePath,
    line: UInt = #line,
    _ operation: () async throws -> Void
  ) async {
    do {
      try await operation()
      XCTFail("Expected \(expected), got success", file: file, line: line)
    } catch let error as DriverDocumentUploadError {
      XCTAssertEqual(error, expected, file: file, line: line)
    } catch {
      XCTFail("Expected \(expected), got \(error)", file: file, line: line)
    }
  }

  private static func presignBody(uploadUrl: String) -> Data {
    let json = """
    { "uploadUrl": "\(uploadUrl)", "key": "driver-applications/u1/license/abc.jpg",
      "expiresAt": "2026-12-03T12:05:00.000Z" }
    """
    return Data(json.utf8)
  }

  private static func response(_ request: URLRequest, status: Int) -> HTTPURLResponse {
    HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!
  }
}

/// Closure-backed transport that keeps every request it was handed.
private struct RecordingTransport: URLSessionProtocol {
  let requests = LockIsolated<[URLRequest]>([])
  let handler: @Sendable (URLRequest) async throws -> (Data, URLResponse)

  init(handler: @Sendable @escaping (URLRequest) async throws -> (Data, URLResponse)) {
    self.handler = handler
  }

  func data(for request: URLRequest) async throws -> (Data, URLResponse) {
    requests.withValue { $0.append(request) }
    return try await handler(request)
  }
}
