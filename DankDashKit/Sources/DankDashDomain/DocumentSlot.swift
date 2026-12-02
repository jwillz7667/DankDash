import Foundation

/// The three required document uploads for driver onboarding. The raw
/// value is the `kind` of a `POST /v1/driver/applications` document entry;
/// ``uploadKind`` is the `kind` of the presigned-upload request.
public enum DocumentSlot: String, Hashable, Sendable, CaseIterable, Codable {
  case driversLicense = "drivers_license"
  case vehicleInsurance = "vehicle_insurance"
  case vehicleRegistration = "vehicle_registration"

  /// `kind` for `POST /v1/driver/applications/document-uploads`
  /// (`license | insurance | registration`, per the remediation contract).
  public var uploadKind: String {
    switch self {
    case .driversLicense: "license"
    case .vehicleInsurance: "insurance"
    case .vehicleRegistration: "registration"
    }
  }

  /// User-facing label for the upload row.
  public var displayLabel: String {
    switch self {
    case .driversLicense: "Driver's license"
    case .vehicleInsurance: "Vehicle insurance"
    case .vehicleRegistration: "Vehicle registration"
    }
  }

  /// Short helper copy under the row name explaining what the
  /// document is.
  public var helperText: String {
    switch self {
    case .driversLicense: "Valid Minnesota driver's license, front side"
    case .vehicleInsurance: "Current proof of insurance — declarations page"
    case .vehicleRegistration: "Most recent vehicle registration certificate"
    }
  }
}
