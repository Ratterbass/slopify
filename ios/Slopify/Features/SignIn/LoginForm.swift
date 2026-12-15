import SwiftUI

/// Sign-in form (web/src/App.jsx Login, phone CSS app.css:1394-1406). With an invite code it is
/// the sign-up form.
struct LoginForm: View {
    @Bindable var model: SignInModel
    @FocusState private var focus: Field?
    @Environment(\.theme) private var theme

    private enum Field { case pairCode }

    var body: some View {
        LoginPage {
            LoginHeading(title: "Slopify", subtitle: L("Your library, on any speaker in the house."))
            if model.oidcEnabled {
                LoginButton(title: L("Continue with {provider}", ["provider": model.oidcProviderName ?? "SSO"]), enabled: !model.busy) {
                    Task { await model.signInWithOIDC() }
                }
            }
            if let e = model.loginError { ErrorBanner(message: e) }
            if model.cloudflareAccessRequired {
                LoginButton(title: L("Continue with Cloudflare Access"), enabled: !model.busy) {
                    Task { await model.signInWithCloudflareAccess() }
                }
                Text(L("This server is protected by Cloudflare Access. Authenticate in the system browser, then sign in to Slopify."))
                    .font(.system(size: 12)).foregroundStyle(theme.fgDim).padding(.top, 2)
            }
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
            // Native only: the web phone page has no server field; the shell reached its server
            // screen from Settings. This is the way back before signing in.
            Button(L("Server address")) { model.editServer() }
                .font(.system(size: 14, weight: .semibold)).foregroundStyle(theme.fgDim)
                .buttonStyle(.pressFade)
                .frame(maxWidth: .infinity)
                .disabled(model.busy)
        }
    }

    private func pair() { guard model.canPair else { return }; Task { await model.pairDevice() } }
}
