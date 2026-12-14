import SwiftUI
import WebKit

@main
struct SlopifyApp: App {
    @State private var app = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .environment(app.account)
                .environment(app.session)
                .environment(app.player)
                .environment(app.likes)
                .environment(app.library)
                .environment(app.offline)
                .environment(app.nav)
                .environment(\.apiClient, app.account.api)
                .themed(app.themeStore)
                .onChange(of: phase) { _, p in if p == .active { Task { await app.start() } } }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(Account.self) private var account

    var body: some View {
        Group {
            switch account.state {
            case .signedIn: MainShell().task { await app.start() }
            case .signedOut, .passwordChange: SignInFlow()
            }
        }
        .alert(L("Cloudflare Access sign-in failed"), isPresented: Binding(
            get: { account.cloudflareAccessError != nil },
            set: { if !$0 { account.dismissCloudflareAccessError() } }
        )) {
            Button(L("Try again")) { account.retryCloudflareAccessLogin() }
            Button(L("OK"), role: .cancel) { account.dismissCloudflareAccessError() }
        } message: {
            Text(account.cloudflareAccessError ?? L("Cloudflare Access sign-in could not be completed."))
        }
        .sheet(isPresented: Binding(
            get: { account.cloudflareAccessNeedsLogin },
            set: { if !$0 { account.dismissCloudflareAccessPrompt() } }
        )) {
            if let base = account.activeBase {
                CloudflareAccessLoginSheet(base: base, account: account)
            }
        }
        .onChange(of: account.state) { old, new in
            if new == .signedOut { app.stop() }
        }
    }
}

struct CloudflareAccessLoginSheet: View {
    let base: URL
    let account: Account
    var onAuthenticated: () -> Void = {}
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            CloudflareAccessWebView(base: base, account: account, onAuthenticated: onAuthenticated)
                .navigationTitle(L("Cloudflare Access"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(L("Cancel")) { account.dismissCloudflareAccessPrompt(); dismiss() }
                    }
                }
        }
    }
}

@MainActor
struct CloudflareAccessWebView: UIViewRepresentable {
    let base: URL
    let account: Account
    let onAuthenticated: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(base: base, account: account, onAuthenticated: onAuthenticated) }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = context.coordinator
        webView.load(URLRequest(url: base.appending(path: "api/healthz")))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate {
        let base: URL
        let account: Account
        let onAuthenticated: () -> Void
        private var verifying = false

        init(base: URL, account: Account, onAuthenticated: @escaping () -> Void) {
            self.base = base; self.account = account; self.onAuthenticated = onAuthenticated
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard !verifying, let url = webView.url,
                  url.scheme == base.scheme, url.host?.lowercased() == base.host?.lowercased(), url.port == base.port else { return }
            verifying = true
            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
                guard let self else { return }
                Task { @MainActor in
                    let hasAccessCookie = cookies.contains { $0.name == "CF_Authorization" }
                    guard hasAccessCookie else { self.verifying = false; return }
                    do {
                        try await self.account.acceptCloudflareAccessCookies(cookies, base: self.base)
                        self.onAuthenticated()
                    } catch {
                        self.account.reportCloudflareAccessError(error)
                        self.verifying = false
                    }
                }
            }
        }
    }
}
