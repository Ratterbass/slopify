import SwiftUI

/// Sign-in form (web/src/App.jsx Login, phone CSS app.css:1394-1406). With an invite code it is
/// the sign-up form.
struct LoginForm: View {
    @Bindable var model: SignInModel
    let account: Account
    @State private var showAccessBrowser = false
    @FocusState private var focus: Field?
    @Environment(\.theme) private var theme

    private enum Field { case username, password, pairCode }

    var body: some View {
        LoginPage {
            LoginHeading(title: "Slopify", subtitle: L("Your library, on any speaker in the house."))
            if model.passwordLoginEnabled { LoginLabeled(title: L("Username")) {
                TextField("", text: $model.username)
                    .textFieldStyle(LoginFieldStyle(focused: focus == .username))
                    .focused($focus, equals: .username)
                    .textContentType(.username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.next)
                    .onSubmit { focus = .password }
            }
            LoginLabeled(title: L("Password")) {
                SecureField("", text: $model.password)
                    .textFieldStyle(LoginFieldStyle(focused: focus == .password))
                    .focused($focus, equals: .password)
                    .textContentType(model.invite == nil ? .password : .newPassword)
                    .submitLabel(.go)
                    .onSubmit(submit)
            } }
            if !model.passwordLoginEnabled || model.invite == nil {
                LoginLabeled(title: L("Pairing code")) {
                    TextField("", text: $model.pairCode)
                        .textFieldStyle(LoginFieldStyle(focused: focus == .pairCode))
                        .focused($focus, equals: .pairCode)
                        .textInputAutocapitalization(.characters).autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit(pair)
                }
                Text(L("Generate a pairing code in Settings on a signed-in device, then enter it here. Codes expire after five minutes and work once."))
                    .font(.system(size: 12)).foregroundStyle(theme.fgDim).padding(.top, 2)
                LoginButton(title: L("Pair this device"), enabled: model.canPair, action: pair)
            }
            if let e = model.loginError { ErrorBanner(message: e) }
            if model.cloudflareAccessRequired {
                LoginButton(title: L("Continue with Cloudflare Access"), enabled: !model.busy) {
                    showAccessBrowser = true
                }
                Text(L("This server is protected by Cloudflare Access. Authenticate to continue, then sign in to Slopify."))
                    .font(.system(size: 12)).foregroundStyle(theme.fgDim).padding(.top, 2)
            }
            if model.invite != nil {
                Text(L("You have been invited. Pick a username and a password (8 characters or more)."))
                    .font(.system(size: 12)).foregroundStyle(theme.fgDim)
                    .padding(.top, 2)
            }
            if model.passwordLoginEnabled { LoginButton(title: buttonTitle, enabled: model.canLogIn, action: submit) }
            if model.oidcEnabled && model.invite == nil {
                LoginButton(title: L("Continue with {provider}", ["provider": model.oidcProviderName ?? "SSO"]), enabled: !model.busy) {
                    Task { await model.signInWithOIDC() }
                }
            }
            // Native only: the web phone page has no server field; the shell reached its server
            // screen from Settings. This is the way back before signing in.
            Button(L("Server address")) { model.editServer() }
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.fgDim)
                .buttonStyle(.pressFade)
                .frame(maxWidth: .infinity)
                .disabled(model.busy)
        }
        .onAppear { focus = .username }
        .sheet(isPresented: $showAccessBrowser) {
            if let base = model.base {
                CloudflareAccessLoginSheet(base: base, account: account) {
                    showAccessBrowser = false
                    Task { await model.accessLoginCompleted() }
                }
            }
        }
    }

    private var buttonTitle: String {
        if model.invite != nil { return model.busy ? L("Creating account…") : L("Create account") }
        return model.busy ? L("Logging in…") : L("Log in")
    }

    private func submit() {
        guard model.canLogIn else { return }
        Task { await model.logIn() }
    }

    private func pair() { guard model.canPair else { return }; Task { await model.pairDevice() } }
}
