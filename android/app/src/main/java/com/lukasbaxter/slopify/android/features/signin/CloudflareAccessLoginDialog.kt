package com.lukasbaxter.slopify.android.features.signin

import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.lukasbaxter.slopify.android.design.L

/** Mirrors iOS's temporary Access login view: browser cookies become an in-memory API credential. */
@Composable
internal fun CloudflareAccessLoginDialog(
    base: String,
    busy: Boolean,
    onCancel: () -> Unit,
    onCookies: (String) -> Unit,
) {
    val context = LocalContext.current
    val currentOnCookies by rememberUpdatedState(onCookies)
    var delivered by remember(base) { mutableStateOf(false) }
    val webView = remember(base) {
        WebView(context).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                    request.url.scheme !in setOf("http", "https")

                override fun onPageFinished(view: WebView, url: String) {
                    super.onPageFinished(view, url)
                    if (delivered || !sameOrigin(base, url)) return
                    val cookies = CookieManager.getInstance().getCookie(url).orEmpty()
                    if (cookies.split(';').any { it.trim().substringBefore('=') == "CF_Authorization" }) {
                        delivered = true
                        currentOnCookies(cookies)
                    }
                }
            }
            loadUrl(base.trimEnd('/') + "/api/healthz")
        }
    }
    DisposableEffect(webView) {
        onDispose {
            webView.stopLoading()
            webView.webViewClient = WebViewClient()
            webView.destroy()
            CookieManager.getInstance().removeAllCookies(null)
        }
    }

    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(L("Cloudflare Access")) },
        text = {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(L("Authenticate with Cloudflare Access to continue. This does not sign you in to Slopify."))
                AndroidView(
                    factory = { webView },
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    update = {},
                )
                if (busy) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                    CircularProgressIndicator()
                }
            }
        },
        confirmButton = { TextButton(onClick = onCancel) { Text(L("Close")) } },
        modifier = Modifier.fillMaxSize().padding(vertical = 24.dp),
    )
}

private fun sameOrigin(base: String, current: String): Boolean {
    val expected = Uri.parse(base)
    val actual = Uri.parse(current)
    return expected.scheme.equals(actual.scheme, ignoreCase = true) &&
        expected.host.equals(actual.host, ignoreCase = true) && expected.port == actual.port
}
