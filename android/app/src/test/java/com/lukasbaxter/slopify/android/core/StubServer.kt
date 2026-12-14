package com.lukasbaxter.slopify.android.core

import com.lukasbaxter.slopify.android.core.api.ApiClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import java.util.concurrent.CopyOnWriteArrayList

/** Records every request and answers from a per-path-suffix table (JSON shapes from API.md). */
class StubServer : AutoCloseable {
    val server = MockWebServer()
    val seen = CopyOnWriteArrayList<RecordedRequest>()
    /** Path suffix -> (status, body). The first match in insertion order wins. */
    val answers = LinkedHashMap<String, Pair<Int, String>>()
    val accessChallenges = mutableSetOf<String>()
    val accessRedirects = mutableSetOf<String>()
    val accessHtmlResponses = mutableSetOf<String>()

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                seen += request
                val path = request.requestUrl?.encodedPath ?: ""
                val (status, body) = synchronized(answers) { answers.entries.firstOrNull { path.endsWith(it.key) }?.value } ?: (200 to "{}")
                val response = MockResponse().setResponseCode(status).setHeader("Content-Type", "application/json").setBody(body)
                if (synchronized(accessChallenges) { accessChallenges.any(path::endsWith) }) {
                    response.setHeader("WWW-Authenticate", "Bearer resource_metadata=\"https://example.test/.well-known/protected\"")
                }
                if (synchronized(accessRedirects) { accessRedirects.any(path::endsWith) }) {
                    response.setResponseCode(302).setHeader("Location", server.url("/cdn-cgi/access/login/test"))
                }
                if (synchronized(accessHtmlResponses) { accessHtmlResponses.any(path::endsWith) }) {
                    response.setHeader("Content-Type", "text/html; charset=utf-8")
                        .setHeader("cf-ray", "test-ray")
                        .setBody("<html>Cloudflare Access</html>")
                }
                return response
            }
        }
        server.start()
    }

    val base: String get() = server.url("/").toString().trimEnd('/')

    fun client(token: String? = "T") = ApiClient(base, token)

    override fun close() = server.shutdown()
}
