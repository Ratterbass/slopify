package com.lukasbaxter.slopify.android.core.auth

import android.net.Uri
import kotlinx.serialization.Serializable
import okhttp3.FormBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.TimeUnit

/** Cloudflare Access Managed OAuth public-client flow. It never uses the Slopify OIDC token. */
internal object CloudflareManagedOAuth {
    const val CALLBACK = "slopify://access/complete"

    @Serializable
    data class Pending(
        val clientId: String,
        val verifier: String,
        val state: String,
        val authorizationEndpoint: String,
        val tokenEndpoint: String,
        val resource: String,
        val redirectUri: String = CALLBACK,
    )

    @Serializable
    data class Tokens(val accessToken: String, val refreshToken: String?, val expiresAt: Long)
    @Serializable
    data class Stored(val pending: Pending, val tokens: Tokens? = null)
    data class Started(val authorizationUrl: String, val pending: Pending)

    fun start(baseUrl: String, http: OkHttpClient): Started {
        val resource = origin(baseUrl)
        val metadata = fetchJson(http, "$resource/.well-known/oauth-authorization-server")
        val authorization = secureEndpoint(metadata.getString("authorization_endpoint"))
        val token = secureEndpoint(metadata.getString("token_endpoint"))
        val registration = secureEndpoint(metadata.getString("registration_endpoint"))

        var verifier: String
        var challenge: String
        do {
            verifier = randomUrl(32)
            challenge = b64(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))
        } while (!challenge.first().isLetterOrDigit())
        val state = randomUrl(24)

        val body = JSONObject()
            .put("client_name", "Slopify Android")
            .put("redirect_uris", org.json.JSONArray().put(CALLBACK))
            .put("token_endpoint_auth_method", "none")
            .put("grant_types", org.json.JSONArray().put("authorization_code").put("refresh_token"))
            .put("response_types", org.json.JSONArray().put("code"))
            .put("resource", resource)
        val clientId = try {
            fetchJson(http, registration, body.toString().toRequestBody("application/json".toMediaType())).getString("client_id")
        } catch (e: Exception) {
            throw IllegalStateException("Cloudflare client registration failed. Enable Managed OAuth and Dynamic Client Registration, and allow the exact redirect URI $CALLBACK in this Access app. ${e.message.orEmpty()}", e)
        }
        require(clientId.isNotBlank() && clientId.length <= 512)

        val pending = Pending(clientId, verifier, state, authorization, token, resource)
        val uri = Uri.parse(authorization).buildUpon()
            .appendQueryParameter("client_id", clientId)
            .appendQueryParameter("redirect_uri", CALLBACK)
            .appendQueryParameter("response_type", "code")
            .appendQueryParameter("scope", "openid email profile")
            .appendQueryParameter("state", state)
            .appendQueryParameter("code_challenge", challenge)
            .appendQueryParameter("code_challenge_method", "S256")
            .appendQueryParameter("resource", resource)
            .build().toString()
        return Started(uri, pending)
    }

    fun complete(callback: String, pending: Pending, http: OkHttpClient): Tokens {
        val code = callbackCode(callback, pending.state) ?: error("Cloudflare Access sign-in response was invalid or incomplete.")
        val body = FormBody.Builder()
            .add("grant_type", "authorization_code")
            .add("client_id", pending.clientId)
            .add("code", code)
            .add("redirect_uri", pending.redirectUri)
            .add("code_verifier", pending.verifier)
            .add("resource", pending.resource)
            .build()
        return parseTokens(fetchJson(http, pending.tokenEndpoint, body))
    }

    fun refresh(pending: Pending, refreshToken: String, http: OkHttpClient): Tokens {
        val body = FormBody.Builder()
            .add("grant_type", "refresh_token")
            .add("client_id", pending.clientId)
            .add("refresh_token", refreshToken)
            .add("resource", pending.resource)
            .build()
        return parseTokens(fetchJson(http, pending.tokenEndpoint, body))
    }

    fun callbackCode(callback: String, expectedState: String): String? = runCatching {
        val uri = java.net.URI(callback)
        if (uri.scheme != "slopify" || uri.rawAuthority != "access" || uri.rawPath != "/complete" || uri.rawUserInfo != null || uri.rawFragment != null || uri.port != -1) return null
        val params = uri.rawQuery.orEmpty().split('&').filter(String::isNotEmpty).groupBy(
            { java.net.URLDecoder.decode(it.substringBefore('='), Charsets.UTF_8.name()) },
            { java.net.URLDecoder.decode(it.substringAfter('=', ""), Charsets.UTF_8.name()) },
        )
        if (params["state"]?.singleOrNull() != expectedState || "error" in params) return null
        params["code"]?.singleOrNull()?.takeIf { it.isNotBlank() && it.length <= 2048 }
    }.getOrNull()

    private fun parseTokens(json: JSONObject): Tokens {
        val access = json.optString("access_token")
        require(access.isNotBlank() && access.length <= 8192 && access.none(Char::isWhitespace)) { "Cloudflare Access returned an invalid token." }
        val seconds = json.optLong("expires_in", 900).coerceIn(30, 86_400)
        return Tokens(access, json.optString("refresh_token").takeIf { it.isNotBlank() }, System.currentTimeMillis() + seconds * 1000)
    }

    private fun fetchJson(http: OkHttpClient, url: String, body: okhttp3.RequestBody? = null): JSONObject {
        // Match iOS URLSession's default request headers. Some Access deployments route
        // based on Accept and return the SPA document when clients force application/json.
        val request = Request.Builder().url(secureEndpoint(url)).apply { if (body != null) post(body) }.build()
        http.newBuilder().callTimeout(20, TimeUnit.SECONDS).build().newCall(request).execute().use { response ->
            val contentType = response.body?.contentType()?.toString().orEmpty()
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                val detail = if (body != null) " Enable Dynamic Client Registration and allow $CALLBACK in this Access app." else " Confirm Managed OAuth is enabled for this Access app."
                throw IllegalStateException("Cloudflare Access setup failed (HTTP ${response.code}).$detail")
            }
            return try { JSONObject(text) }
            catch (e: org.json.JSONException) {
                val endpoint = runCatching { Uri.parse(url).let { "${it.host}${it.encodedPath}" } }.getOrNull() ?: "the OAuth endpoint"
                throw IllegalStateException("Cloudflare returned a non-JSON response (HTTP ${response.code}, ${contentType.ifBlank { "unknown content type" }}) from $endpoint. Confirm Managed OAuth and Dynamic Client Registration are enabled and these endpoints are reachable without a login-page redirect.", e)
            }
        }
    }

    private fun origin(raw: String): String {
        val u = Uri.parse(raw)
        require(u.scheme == "https" && !u.host.isNullOrBlank() && u.userInfo == null)
        return Uri.Builder().scheme("https").encodedAuthority(u.encodedAuthority).build().toString()
    }

    private fun secureEndpoint(raw: String): String {
        val u = Uri.parse(raw)
        require(u.scheme == "https" && !u.host.isNullOrBlank() && u.userInfo == null && u.fragment == null)
        return raw
    }

    private fun randomUrl(size: Int): String = ByteArray(size).also { SecureRandom().nextBytes(it) }.let(::b64)
    private fun b64(value: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(value)
}
