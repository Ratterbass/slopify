package com.lukasbaxter.slopify.android.app

import android.content.Intent
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.core.util.Consumer
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lukasbaxter.slopify.android.core.auth.AccountState
import com.lukasbaxter.slopify.android.features.signin.SignInFlow
import kotlinx.coroutines.launch

/** Signed in: the shell. Otherwise sign-in (password change included). */
@Composable
fun RootView() {
    val app = LocalAppModel.current
    val state by app.account.state.collectAsStateWithLifecycle()
    val activeBase by app.account.activeBase.collectAsStateWithLifecycle()
    val accessRequired by app.account.cloudflareAccessRequired.collectAsStateWithLifecycle()
    val accessError by app.account.cloudflareAccessError.collectAsStateWithLifecycle()
    val activity = LocalActivity.current as? ComponentActivity
    val scope = rememberCoroutineScope()
    LaunchedEffect(activity, state) {
        if (state == AccountState.SignedIn) {
            val url = activity?.intent?.dataString
            if (url?.startsWith("slopify://access/complete") == true) {
                app.account.activeBase.value?.let { base -> scope.launch {
                    runCatching { app.account.completeCloudflareAccess(url, base) }
                        .onFailure(app.account::reportCloudflareAccessError)
                } }
                activity.intent = Intent(activity.intent).setData(null)
            }
        }
    }
    DisposableEffect(activity, state) {
        if (activity == null || state != AccountState.SignedIn) return@DisposableEffect onDispose { }
        val listener = Consumer<Intent> { intent ->
            val url = intent.dataString
            if (url?.startsWith("slopify://access/complete") == true) {
                intent.data = null
                app.account.activeBase.value?.let { base -> scope.launch {
                    runCatching { app.account.completeCloudflareAccess(url, base) }
                        .onFailure(app.account::reportCloudflareAccessError)
                } }
            }
        }
        activity.addOnNewIntentListener(listener)
        onDispose { activity.removeOnNewIntentListener(listener) }
    }
    when (state) {
        AccountState.SignedIn -> MainShell()
        AccountState.SignedOut, AccountState.PasswordChange -> SignInFlow()
    }
    if (accessRequired && state == AccountState.SignedIn) {
        AlertDialog(
            onDismissRequest = { app.account.dismissCloudflareAccessPrompt() },
            title = { Text("Cloudflare Access") },
            text = { Text(if (activeBase == null) "The server address is unavailable. Reconnect and try again." else "Authenticate with Cloudflare Access in your browser, then return here. This does not sign you in to Slopify.") },
            confirmButton = {
                TextButton(enabled = activeBase != null, onClick = {
                    val base = activeBase ?: return@TextButton
                    scope.launch {
                        runCatching {
                            val url = app.account.startCloudflareAccess(base)
                            (activity as? com.lukasbaxter.slopify.android.app.MainActivity)
                                ?.launchCloudflareAccessAuth(url)
                                ?: error("Could not open a browser for Cloudflare Access sign-in.")
                        }.onFailure(app.account::reportCloudflareAccessError)
                    }
                }) { Text("Open browser") }
            },
            dismissButton = { TextButton(onClick = { app.account.dismissCloudflareAccessPrompt() }) { Text("Cancel") } },
        )
    }
    if (accessError != null) AlertDialog(
        onDismissRequest = { app.account.dismissCloudflareAccessError() },
        title = { Text("Cloudflare Access sign-in failed") },
        text = { Text(accessError.orEmpty()) },
        confirmButton = { TextButton(onClick = {
            app.account.retryCloudflareAccessLogin()
        }) { Text("Try again") } },
        dismissButton = { TextButton(onClick = { app.account.dismissCloudflareAccessError() }) { Text("OK") } },
    )
}
