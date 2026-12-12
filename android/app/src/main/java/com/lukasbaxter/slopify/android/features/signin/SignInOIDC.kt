package com.lukasbaxter.slopify.android.features.signin

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

/** Strict parser for the one-time callback returned by the browser OIDC flow. */
internal object SignInOIDC {
    sealed interface Callback {
        data class Ticket(val value: String) : Callback
        data object Error : Callback
        data object Invalid : Callback
    }

    fun ticket(raw: String): Callback {
        val uri = runCatching { URI(raw) }.getOrNull() ?: return Callback.Invalid
        if (uri.scheme != "slopify" || uri.host != "oidc" || uri.rawPath != "/complete" ||
            uri.port != -1 || uri.rawUserInfo != null || uri.rawFragment != null) return Callback.Invalid
        val values = mutableListOf<Pair<String, String>>()
        for (part in uri.rawQuery.orEmpty().split('&').filter(String::isNotEmpty)) {
            val split = part.split('=', limit = 2)
            val key = decode(split[0]) ?: return Callback.Invalid
            val value = decode(split.getOrElse(1) { "" }) ?: return Callback.Invalid
            values += key to value
        }
        if (values.any { it.first == "error" }) return Callback.Error
        val tickets = values.filter { it.first == "ticket" }.map { it.second }
        if (tickets.size != 1) return Callback.Invalid
        val value = tickets.single()
        if (value.isBlank() || value.length > 256) return Callback.Invalid
        return Callback.Ticket(value)
    }

    private fun decode(value: String): String? = runCatching {
        URLDecoder.decode(value, StandardCharsets.UTF_8.name())
    }.getOrNull()
}
