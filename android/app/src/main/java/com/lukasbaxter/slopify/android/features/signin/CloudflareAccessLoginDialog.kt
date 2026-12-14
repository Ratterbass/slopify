package com.lukasbaxter.slopify.android.features.signin

import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.lukasbaxter.slopify.android.core.auth.Account
import kotlinx.coroutines.launch

@Composable
internal fun CloudflareAccessLoginDialog(
    base: String,
    account: Account,
    onCancel: () -> Unit,
    onAuthenticated: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val verifying = remember { mutableStateOf(false) }
    Dialog(onDismissRequest = onCancel, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Cloudflare Access", modifier = Modifier.align(Alignment.CenterVertically))
                    TextButton(onClick = onCancel) { Text("Cancel") }
                }
                AndroidView(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    factory = { context ->
                        WebView(context).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                            webViewClient = object : WebViewClient() {
                                override fun onPageFinished(view: WebView, url: String) {
                                    val target = Uri.parse(base)
                                    val page = Uri.parse(url)
                                    if (page.scheme != target.scheme || page.host != target.host || page.port != target.port || verifying.value) return
                                    val raw = CookieManager.getInstance().getCookie(base).orEmpty()
                                    val allowed = setOf("CF_Authorization", "CF_Binding", "CF_AppSession", "CF_Session", "CF_Device", "cf_clearance")
                                    val selected = raw.split(';').map(String::trim).filter { it.substringBefore('=') in allowed }.joinToString("; ")
                                    if (selected.split(';').none { it.trim().startsWith("CF_Authorization=") }) return
                                    verifying.value = true
                                    CookieManager.getInstance().removeAllCookies { CookieManager.getInstance().flush() }
                                    scope.launch {
                                        runCatching { account.acceptCloudflareAccessCookies(selected, base) }
                                            .onSuccess { onAuthenticated() }
                                            .onFailure(account::reportCloudflareAccessError)
                                        verifying.value = false
                                    }
                                }
                            }
                            loadUrl(base.trimEnd('/') + "/api/healthz")
                        }
                    },
                )
            }
        }
    }
}
