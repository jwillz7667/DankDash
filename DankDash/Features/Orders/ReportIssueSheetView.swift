import SwiftUI
import ComposableArchitecture
import DankDashDesignSystem
import DankDashDomain
import DankDashFeatures

/// "Report an issue" sheet, bound to ``OrderTrackingFeature``. Category and
/// description live in reducer state (not `@State`) so the submit effect can
/// read them and partial input survives the sheet being dismissed and
/// re-presented — same pattern as ``RatingSheetView``.
///
/// Submit posts to `POST /v1/orders/:id/dispute` via `.submitDisputeTapped`;
/// on success the reducer stores the dispute, dismisses the sheet, and
/// optimistically flips the order to `disputed`. Cancel routes through
/// `.dismissReportIssueSheet`.
struct ReportIssueSheetView: View {
  @Bindable var store: StoreOf<OrderTrackingFeature>

  var body: some View {
    VStack(alignment: .leading, spacing: DankSpacing.lg) {
      header
      categoryField
      descriptionField
      if let message = store.disputeError {
        errorLine(message)
      }
      Spacer(minLength: 0)
      actions
    }
    .padding(DankSpacing.lg)
    .background(DankColor.cream)
  }

  private var header: some View {
    VStack(alignment: .leading, spacing: DankSpacing.xs) {
      Text("Report an issue")
        .font(DankFont.title)
        .foregroundStyle(DankColor.Text.primary)
      Text("Tell us what went wrong with this order and we'll make it right.")
        .font(DankFont.bodySmall)
        .foregroundStyle(DankColor.Text.secondary)
    }
    .accessibilityElement(children: .combine)
  }

  private var categoryField: some View {
    VStack(alignment: .leading, spacing: DankSpacing.xs) {
      Text("What happened?")
        .font(DankFont.caption)
        .foregroundStyle(DankColor.Text.secondary)
      Picker(
        "What happened?",
        selection: Binding(
          get: { store.disputeCategory },
          set: { store.send(.disputeCategoryChanged($0)) }
        )
      ) {
        ForEach(DisputeCategory.allCases, id: \.self) { category in
          Text(category.displayLabel).tag(category)
        }
      }
      .pickerStyle(.menu)
      .tint(DankColor.primary)
      .accessibilityLabel("Issue category")
    }
  }

  private var descriptionField: some View {
    VStack(alignment: .leading, spacing: DankSpacing.xs) {
      Text("Describe the issue")
        .font(DankFont.caption)
        .foregroundStyle(DankColor.Text.secondary)
      ZStack(alignment: .topLeading) {
        RoundedRectangle(cornerRadius: DankRadius.md, style: .continuous)
          .stroke(DankColor.primary.opacity(0.18), lineWidth: 1)
          .background(
            RoundedRectangle(cornerRadius: DankRadius.md, style: .continuous)
              .fill(.background)
          )
        if store.disputeDescription.isEmpty {
          Text("Add any details that help us understand the problem.")
            .font(DankFont.body)
            .foregroundStyle(DankColor.Text.muted)
            .padding(.horizontal, DankSpacing.md)
            .padding(.vertical, DankSpacing.sm + 2)
            .allowsHitTesting(false)
        }
        TextEditor(
          text: Binding(
            get: { store.disputeDescription },
            set: { store.send(.disputeDescriptionChanged($0)) }
          )
        )
        .font(DankFont.body)
        .scrollContentBackground(.hidden)
        .padding(.horizontal, DankSpacing.sm)
        .padding(.vertical, DankSpacing.xs)
        .frame(minHeight: 120)
        .accessibilityLabel("Issue description")
      }
    }
  }

  private func errorLine(_ message: String) -> some View {
    HStack(alignment: .top, spacing: DankSpacing.xs) {
      Image(systemName: "exclamationmark.triangle.fill")
        .foregroundStyle(DankColor.Semantic.danger)
        .accessibilityHidden(true)
      Text(message)
        .font(DankFont.bodySmall)
        .foregroundStyle(DankColor.Text.primary)
      Spacer(minLength: 0)
    }
    .padding(DankSpacing.sm)
    .background(DankColor.Semantic.danger.opacity(0.08))
    .clipShape(RoundedRectangle(cornerRadius: DankRadius.md, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Error: \(message)")
  }

  private var actions: some View {
    VStack(spacing: DankSpacing.sm) {
      Button(action: { store.send(.submitDisputeTapped) }) {
        HStack(spacing: DankSpacing.xs) {
          if store.isSubmittingDispute {
            ProgressView()
              .progressViewStyle(.circular)
              .tint(DankColor.Text.onPrimary)
          }
          Text(store.isSubmittingDispute ? "Submitting…" : "Submit report")
            .font(DankFont.headline)
        }
        .frame(maxWidth: .infinity, minHeight: 52)
        .padding(.horizontal, DankSpacing.lg)
        .background(store.canSubmitDispute ? DankColor.primary : DankColor.primary.opacity(0.4))
        .foregroundStyle(DankColor.Text.onPrimary)
        .clipShape(RoundedRectangle(cornerRadius: DankRadius.md, style: .continuous))
      }
      .disabled(!store.canSubmitDispute)
      .accessibilityLabel("Submit report")

      Button(action: { store.send(.dismissReportIssueSheet) }) {
        Text("Cancel")
          .font(DankFont.body.weight(.semibold))
          .foregroundStyle(DankColor.primary)
          .frame(maxWidth: .infinity, minHeight: 44)
      }
      .accessibilityLabel("Cancel report")
    }
  }
}
