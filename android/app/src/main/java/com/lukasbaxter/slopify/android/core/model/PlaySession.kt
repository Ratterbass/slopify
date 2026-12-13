package com.lukasbaxter.slopify.android.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class PlayMetadata(val title: String, val artist: String, val album: String? = null)

@Serializable
data class PlaySession(
    @SerialName("clientEventId") val eventId: String,
    @SerialName("trackId") val trackId: String,
    @SerialName("startedAt") val startedAt: Long,
    @SerialName("listenedMs") val listenedMs: Long,
    @SerialName("endMs") val endMs: Long,
    @SerialName("durationMs") val durationMs: Long?,
    val completed: Boolean,
    val source: String = "offline",
    @SerialName("contextId") val contextId: String? = null,
    val metadata: PlayMetadata? = null,
)
