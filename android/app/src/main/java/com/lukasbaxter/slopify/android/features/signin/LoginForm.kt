package com.lukasbaxter.slopify.android.features.signin

import android.content.Intent
import android.net.Uri
import com.lukasbaxter.slopify.android.app.LocalAppModel
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.activity.compose.LocalActivity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.design.components.ErrorBanner
import com.lukasbaxter.slopify.android.design.theme.LocalTheme
import com.lukasbaxter.slopify.android.design.theme.TextStyles
import kotlinx.coroutines.launch

/**
 * Native sign-in offers SSO and device pairing. No logo (removed on iOS).
 */
@Composable
internal fun LoginForm(model: SignInModel) {
    val theme = LocalTheme.current
    val s by model.state.collectAsStateWithLifecycle()
    val scope = LocalAppModel.current.scope // outlives this form (the stage change removes it)
    val context = LocalContext.current
    val activity = LocalActivity.current as? com.lukasbaxter.slopify.android.app.MainActivity
    LoginPage {
        // "Slopify" is the product name (web h1 is not translated).
        LoginHeading(title = "Slopify", subtitle = L("Your library, on any speaker in the house."))
        if (s.cloudflareAccessRequired) {
            LoginButton(L("Continue with Cloudflare Access"), enabled = !s.busy) {
                scope.launch {
                    model.startCloudflareAccess()?.let { url ->
                        runCatching { activity?.launchCloudflareAccessAuth(url) ?: error("Could not open a browser for Cloudflare Access sign-in.") }
                            .onFailure { model.cloudflareAccessBrowserLaunchFailed() }
                    }
                }
            }
            Text(L("Authenticate with Cloudflare Access in your browser, then return here. This does not sign you in to Slopify."), style = TextStyles.marginal, color = theme.fgDim)
        }
        if (s.oidcEnabled) {
            LoginButton(L("Continue with {provider}", "provider" to (s.oidcProviderName ?: "SSO")), enabled = !s.busy) {
                scope.launch {
                    model.startOidc()?.let { url ->
                        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                            .onFailure { model.oidcBrowserLaunchFailed() }
                    }
                }
            }
        }
        s.loginError?.let { ErrorBanner(it) }
        LoginLabeled(L("Pairing code")) {
            LoginField(s.pairCode, model::setPairCode, SignInFieldKind.Username, ImeAction.Go, { scope.launch { model.pairDevice() } })
        }
        Text(L("Generate a pairing code in Settings on a signed-in device, then enter it here. Codes expire after five minutes and work once."), style = TextStyles.marginal, color = theme.fgDim, modifier = Modifier.padding(top = 2.dp))
        LoginButton(L("Pair this device"), enabled = s.canPair, onClick = { scope.launch { model.pairDevice() } })
        // Native only: the web phone page has no server field; the shell reached its server
        // screen from Settings. This is the way back before signing in.
        SignInTextLink(L("Server address"), enabled = !s.busy, modifier = Modifier.fillMaxWidth().wrapContentWidth()) { model.editServer() }
    }
}
