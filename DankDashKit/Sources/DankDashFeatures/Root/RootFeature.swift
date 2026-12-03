import Foundation
import ComposableArchitecture
import DankDashDomain
import DankDashNetwork

/// Top-level navigation reducer. Owns one persistent State and routes
/// view rendering via a `Screen` tag:
///
///   1. `bootstrapping` — probes the keychain for a stored session on
///      launch (presence only).
///   2. `ageGate` — under-21 hard gate (Minn. Stat. §342.27 forbids
///      cannabis content for minors; KYC in Phase 17 is the authority,
///      this is the client-side first-line UX guard).
///   3. `auth` — login / sign-up / forgot-password sub-flow.
///   4. `signedIn` — home placeholder; Phase 17 swaps this for the
///      catalog/cart features.
///
/// Child feature states live on the root State (not nested in the enum)
/// so they survive screen transitions and so the reducer compositions
/// stay flat — `Scope(state:action:)` rather than `ifCaseLet`.
///
/// Session persistence: a stored session routes straight to `signedIn`
/// with no unlock gate — the tokens are `.afterFirstUnlock` keychain
/// items the 401-refresh path reads non-interactively, so a signed-in
/// user stays signed in across relaunches without re-entering a password
/// or passing Face ID. (Biometry is reserved for payment, which happens
/// on the web checkout.)
@Reducer
public struct RootFeature: Sendable {
  @ObservableState
  public struct State: Equatable, Sendable {
    public var screen: Screen
    public var ageGate: AgeGateFeature.State
    public var login: LoginFeature.State
    public var signUp: SignUpFeature.State
    public var forgotPassword: ForgotPasswordFeature.State?
    public var authScreen: AuthScreen
    public var signedInUser: UserSummaryDTO?
    public var browse: BrowseFeature.State

    /// Parsed-but-not-yet-handled deep link. Set by ``Action/deepLinkReceived``
    /// when a `dankdash://...` URL lands while the app is foreground or
    /// resumed; cleared by ``Action/deepLinkConsumed`` once the view
    /// layer has acted on it (typically by switching tab and pushing
    /// the matching screen). Stays on State across screen rebuilds so a
    /// deep link that arrives during bootstrap survives the
    /// `bootstrapping → signedIn` transition.
    public var pendingDeepLink: DeepLinkRoute?

    public enum Screen: Equatable, Sendable {
      case bootstrapping
      case ageGate
      case auth
      case signedIn
    }

    public enum AuthScreen: Equatable, Sendable {
      case login
      case signUp
      case forgotPassword
    }

    public init(
      screen: Screen = .bootstrapping,
      ageGate: AgeGateFeature.State = .init(),
      login: LoginFeature.State = .init(),
      signUp: SignUpFeature.State = .init(),
      forgotPassword: ForgotPasswordFeature.State? = nil,
      authScreen: AuthScreen = .login,
      signedInUser: UserSummaryDTO? = nil,
      browse: BrowseFeature.State = .init(),
      pendingDeepLink: DeepLinkRoute? = nil
    ) {
      self.screen = screen
      self.ageGate = ageGate
      self.login = login
      self.signUp = signUp
      self.forgotPassword = forgotPassword
      self.authScreen = authScreen
      self.signedInUser = signedInUser
      self.browse = browse
      self.pendingDeepLink = pendingDeepLink
    }
  }

  public enum Action: Sendable {
    case onAppear
    case bootstrapResolved(hasSession: Bool)
    case ageGate(AgeGateFeature.Action)
    case authLoginScreenSelected
    case authSignUpScreenSelected
    case authForgotPasswordTapped
    case login(LoginFeature.Action)
    case signUp(SignUpFeature.Action)
    case forgotPassword(ForgotPasswordFeature.Action)
    case browse(BrowseFeature.Action)
    case signOutTapped

    /// The API layer ended the session on its own (a 401 the refresh path
    /// could not cure). Tokens are already cleared; the root routes back
    /// to sign-in and stops session-scoped effects.
    case sessionInvalidated

    /// Surface for `SwiftUI.View.onOpenURL` — receives every URL the
    /// app is launched with or resumed by. The reducer parses via
    /// ``DeepLinkRouter/route(_:)``; unknown URLs are silently
    /// ignored so the rest of the app stays insulated from arbitrary
    /// input.
    case deepLinkReceived(URL)

    /// Surface for the view layer to ack a pending deep link once it
    /// has finished the navigation work (switching tab + pushing the
    /// matching detail screen). Clearing the route prevents a re-trigger
    /// on the next view rebuild.
    case deepLinkConsumed
  }

  @Dependency(\.tokenStore) var tokens
  @Dependency(\.realtimeClient) var realtimeClient
  @Dependency(\.sessionClient) var session

  public init() {}

  private enum CancelID: Hashable {
    case sessionInvalidations
  }

  /// Tears the session down to the signed-out baseline: drops the cached
  /// user, resets every auth sub-flow and the browse subtree, and routes
  /// back to the login screen. Shared by the explicit sign-out CTA, the
  /// Account tab's delegated sign-out, account deletion and a session the
  /// API layer ended, so every path leaves identical state. The caller
  /// still owns the session teardown effect.
  private static func resetToSignedOut(_ state: inout State) {
    state.signedInUser = nil
    state.login = .init()
    state.signUp = .init()
    state.forgotPassword = nil
    state.authScreen = .login
    state.screen = .auth
    state.browse = .init()
    state.pendingDeepLink = nil
  }

  public var body: some ReducerOf<Self> {
    Scope(state: \.ageGate, action: \.ageGate) {
      AgeGateFeature()
    }

    Scope(state: \.login, action: \.login) {
      LoginFeature()
    }

    Scope(state: \.signUp, action: \.signUp) {
      SignUpFeature()
    }

    Scope(state: \.browse, action: \.browse) {
      BrowseFeature()
    }

    Reduce { state, action in
      switch action {
      case .onAppear:
        guard case .bootstrapping = state.screen else { return .none }
        return .merge(
          .run { send in
            // Presence probe only (no decrypt). A stored session routes
            // straight to signedIn — the tokens are non-interactive
            // keychain items, so persistence needs no unlock gate.
            let hasSession = await tokens.hasSession()
            await send(.bootstrapResolved(hasSession: hasSession))
          },
          // App-lifetime subscription: a terminal 401 anywhere in the app
          // lands here so the whole tree is torn down, not just the screen
          // whose request happened to fail.
          .run { send in
            for await _ in await session.invalidations() {
              await send(.sessionInvalidated)
            }
          }
          .cancellable(id: CancelID.sessionInvalidations, cancelInFlight: true)
        )

      case .bootstrapResolved(let hasSession):
        // A stored session means the user stays signed in across launches
        // with no password / Face ID prompt — the 401-refresh path reads
        // the refresh token non-interactively to keep it alive.
        state.screen = hasSession ? .signedIn : .ageGate
        return .none

      case .ageGate(.delegate(.passed)):
        state.screen = .auth
        return .none

      case .ageGate:
        return .none

      case .authLoginScreenSelected:
        state.authScreen = .login
        return .none

      case .authSignUpScreenSelected:
        state.authScreen = .signUp
        return .none

      case .authForgotPasswordTapped:
        state.authScreen = .forgotPassword
        state.forgotPassword = ForgotPasswordFeature.State(email: state.login.email)
        return .none

      case .login(.delegate(.authenticated(let user, _))):
        state.signedInUser = user
        state.screen = .signedIn
        // Bind this device's push token to the user who just signed in.
        return .run { _ in await session.didSignIn() }

      case .login:
        return .none

      case .signUp(.delegate(.registered(let user, _))):
        state.signedInUser = user
        state.screen = .signedIn
        return .run { _ in await session.didSignIn() }

      case .signUp:
        return .none

      case .forgotPassword(.delegate(.dismissed)):
        state.forgotPassword = nil
        state.authScreen = .login
        return .none

      case .forgotPassword:
        return .none

      // The Account tab can't own sign-out — clearing tokens and
      // resetting the screen stack is the root's job — so it routes the
      // request up through ``BrowseFeature/Action/Delegate``.
      case .browse(.delegate(.signOutRequested)):
        Self.resetToSignedOut(&state)
        return signOutEffect()

      // Account deletion completed server-side: the session is already dead
      // there, so skip the server calls and only clear local state.
      case .browse(.delegate(.accountDeletionCompleted)):
        Self.resetToSignedOut(&state)
        return .run { _ in
          await realtimeClient.disconnect()
          await session.discardLocalSession()
        }

      case .browse:
        return .none

      case .signOutTapped:
        Self.resetToSignedOut(&state)
        return signOutEffect()

      case .sessionInvalidated:
        // Already signed out (or never signed in): nothing to tear down.
        guard state.screen == .signedIn else { return .none }
        Self.resetToSignedOut(&state)
        // The API layer already cleared the tokens; the socket and the
        // stored push registration id are what's left.
        return .run { _ in
          await realtimeClient.disconnect()
          await session.didInvalidate()
        }

      case .deepLinkReceived(let url):
        // Pure parse. Unknown / malformed URLs are silently ignored —
        // arbitrary URLs can land in `.onOpenURL` and we don't surface
        // a banner for them.
        guard let route = DeepLinkRouter.route(url) else { return .none }
        state.pendingDeepLink = route
        return .none

      case .deepLinkConsumed:
        state.pendingDeepLink = nil
        return .none
      }
    }
    .ifLet(\.forgotPassword, action: \.forgotPassword) {
      ForgotPasswordFeature()
    }
  }

  /// Voluntary sign-out. The socket goes first — a connection
  /// authenticated as the previous user must not survive into the next
  /// sign-in (its auto-reconnect would replay the old JWT). Then the
  /// session client retires the push registration, revokes the server
  /// session and clears the keychain.
  private func signOutEffect() -> Effect<Action> {
    .run { _ in
      await realtimeClient.disconnect()
      await session.signOut()
    }
  }
}
