package com.lionreader.shared.api

import com.lionreader.shared.auth.AppAuth
import io.ktor.client.HttpClient
import io.ktor.client.plugins.timeout
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.parameter
import io.ktor.client.request.prepareRequest
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.request.url
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.OutgoingContent
import io.ktor.http.contentType
import io.ktor.http.isSuccess
import io.ktor.utils.io.readAvailable
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject

/** Longest a chunk of cloud speech may take to arrive; a slow provider's long chunk is ~20s. */
private const val SPEECH_TIMEOUT_MILLIS = 180_000L

/**
 * Longest a file upload may take: sending a file of up to [ServerLimits.EBOOK_UPLOAD_BYTES] over a
 * slow connection, and the server converting it (an ebook import saves every chapter, and uploads
 * its images, before it answers: War and Peace's 386 chapters take a few seconds). A request cut
 * short is retried.
 */
private const val UPLOAD_TIMEOUT_MILLIS = 300_000L

/** Longest the speech stream may go quiet, before the first audio or between parts. */
private const val SPEECH_STALL_MILLIS = 60_000L

/**
 * A non-2xx response, or no response at all when signed out (status 0); [failure] says what it
 * means. [serverMessage] is the server's own explanation, when it sent one; [appErrorCode] its
 * machine-readable reason, for the errors that have one (e.g. `NEEDS_GOOGLE_SIGNIN`).
 */
class ApiException(
    val status: Int,
    message: String,
    val serverMessage: String? = null,
    val appErrorCode: String? = null,
) : Exception(message)

enum class ListFilter {
    ALL,
    STARRED,
    SAVED,
}

/** The `/api/v1` endpoints the app uses, authenticated with [AppAuth]. */
class LionReaderApi(private val http: HttpClient, private val auth: AppAuth) {
    private val base = "${auth.serverUrl}/api/v1"

    suspend fun listEntries(
        filter: ListFilter,
        cursor: String?,
        subscriptionId: String? = null,
    ): EntryListPage =
        get(EntryListPage.serializer(), "/entries") {
            when (filter) {
                ListFilter.ALL -> {}
                ListFilter.STARRED -> parameter("starredOnly", true)
                ListFilter.SAVED -> parameter("type", "saved")
            }
            subscriptionId?.let { parameter("subscriptionId", it) }
            parameter("limit", ServerLimits.ENTRIES_PAGE_SIZE)
            cursor?.let { parameter("cursor", it) }
        }

    /** Every entry the user has scored, highest first, then the rest (#2064). */
    suspend fun listByScore(cursor: String?): EntryListPage =
        get(EntryListPage.serializer(), "/entries") {
            parameter("sortBy", "score")
            parameter("sortOrder", "highest")
            parameter("limit", ServerLimits.ENTRIES_PAGE_SIZE)
            cursor?.let { parameter("cursor", it) }
        }

    /** The server's Recently Read: entries whose read state changed, latest first. */
    suspend fun listRecentlyRead(
        cursor: String?,
        limit: Int = ServerLimits.ENTRIES_PAGE_SIZE,
    ): EntryListPage =
        get(EntryListPage.serializer(), "/entries") {
            parameter("sortBy", "readChanged")
            parameter("limit", limit)
            cursor?.let { parameter("cursor", it) }
        }

    /** In as many requests as the server's limit on ids per request needs. */
    suspend fun getEntries(ids: List<String>): List<FullEntry> =
        ids.chunked(ServerLimits.ENTRIES_PAGE_SIZE).flatMap {
            post(
                    GetManyResponse.serializer(),
                    "/entries/batch",
                    GetManyRequest(it),
                    GetManyRequest.serializer(),
                )
                .entries
        }

    suspend fun markRead(request: MarkReadRequest): BulkStateResponse =
        post(
            BulkStateResponse.serializer(),
            "/entries/mark-read",
            request,
            MarkReadRequest.serializer(),
        )

    suspend fun setStarred(request: SetStarredRequest): BulkStateResponse =
        post(
            BulkStateResponse.serializer(),
            "/entries/starred",
            request,
            SetStarredRequest.serializer(),
        )

    /** The user's position in the entry, or null if they have none. */
    suspend fun readingPosition(entryId: String): ServerReadingPosition? =
        get(ReadingPositionResponse.serializer(), "/entries/$entryId/reading-position") {}
            .readingPosition

    suspend fun setReadingPosition(
        entryId: String,
        request: SetReadingPositionRequest,
    ): ServerReadingPosition =
        send(
                HttpMethod.Put,
                SetReadingPositionResponse.serializer(),
                "/entries/$entryId/reading-position",
                request,
                SetReadingPositionRequest.serializer(),
            )
            .readingPosition

    suspend fun listSubscriptions(cursor: String?): SubscriptionPage =
        get(SubscriptionPage.serializer(), "/subscriptions") {
            parameter("limit", ServerLimits.SUBSCRIPTIONS_PAGE_SIZE)
            cursor?.let { parameter("cursor", it) }
        }

    /** Reads the feed at [url] (a feed's URL, or a page that links one) without subscribing. */
    suspend fun previewFeed(url: String): FeedPreview =
        get(FeedPreviewResponse.serializer(), "/feeds/preview") { parameter("url", url) }.feed

    /**
     * Subscribes to the feed at [url]. Subscribing to a feed the user already has returns that
     * subscription, unchanged.
     */
    suspend fun subscribe(url: String): Subscription =
        post(
            Subscription.serializer(),
            "/subscriptions",
            CreateSubscriptionRequest(url),
            CreateSubscriptionRequest.serializer(),
        )

    /** Turns full content on or off for a subscription; the subscription as it now is. */
    suspend fun setFullContent(subscriptionId: String, enabled: Boolean): Subscription =
        send(
            HttpMethod.Patch,
            Subscription.serializer(),
            "/subscriptions/$subscriptionId",
            UpdateSubscriptionRequest(enabled),
            UpdateSubscriptionRequest.serializer(),
        )

    /**
     * Has the server fetch the article from the entry's URL. It keeps the result (and the failure,
     * which the result says), and reports the entry updated when what it shows changed.
     */
    suspend fun fetchFullContent(entryId: String): FetchFullContentResult =
        post(
            FetchFullContentResult.serializer(),
            "/entries/$entryId/fetch-full-content",
            FetchFullContentRequest(),
            FetchFullContentRequest.serializer(),
        )

    suspend fun listTags(): TagList = get(TagList.serializer(), "/tags") {}

    /** The account this token belongs to. */
    suspend fun me(): AccountUser = get(Me.serializer(), "/auth/me") {}.user

    /**
     * The cloud voices this user can use (none without a speech provider key on either side), with
     * the picked [voice] of [model] among them while its provider still has it.
     */
    suspend fun voiceModels(model: String? = null, voice: String? = null): VoiceModels =
        get(VoiceModels.serializer(), "/narration/voice-models") {
            model?.let { parameter("model", it) }
            voice?.let { parameter("voice", it) }
        }

    /**
     * Speaks [text] (at most [ServerLimits.CLOUD_SPEECH_CHARS]) with a cloud voice, handing
     * [onAudio] the audio (AAC in fragmented MP4) as the server streams it. Throws [ApiException]
     * for an error answer; a failure once audio has started throws from reading it.
     */
    suspend fun streamSpeech(
        model: String,
        voice: String,
        text: String,
        pauseSeconds: Float,
        waiting: Boolean,
        onAudio: suspend (ByteArray) -> Unit,
    ) = withToken { token, canRetry ->
        http
            .prepareRequest {
                method = HttpMethod.Post
                url("$base/narration/speech")
                contentType(ContentType.Application.Json)
                setBody(
                    ApiJson.encodeToString(
                        SpeechRequest.serializer(),
                        SpeechRequest(model, voice, text, pauseSeconds, waiting),
                    )
                )
                bearerAuth(token)
                timeout {
                    requestTimeoutMillis = SPEECH_TIMEOUT_MILLIS
                    socketTimeoutMillis = SPEECH_STALL_MILLIS
                }
            }
            .execute { response ->
                checkAnswer(response, canRetry)
                // A captive portal's page, say.
                if (response.contentType()?.match(ContentType.Audio.MP4) != true) {
                    throw ApiException(response.status.value, "Not audio")
                }
                val body = response.bodyAsChannel()
                val buffer = ByteArray(16 * 1024)
                while (true) {
                    val read = body.readAvailable(buffer, 0, buffer.size)
                    if (read < 0) break
                    if (read > 0) onAudio(buffer.copyOf(read))
                }
            }
    }

    /** Saves a link as a saved article (the server fetches it). */
    suspend fun saveArticle(url: String): SavedArticle =
        post(
                SaveArticleResponse.serializer(),
                "/saved",
                SaveArticleRequest(url),
                SaveArticleRequest.serializer(),
            )
            .article

    /**
     * Saves a file as a saved article: the server converts it by its [filename]'s extension (a PDF,
     * Word document, HTML, Markdown or text file) and rejects anything else. Retrying with the same
     * [idempotencyKey] (letters, digits, `-` and `_`) returns the article already saved.
     */
    suspend fun uploadFile(
        filename: String,
        bytes: ByteArray,
        idempotencyKey: String,
    ): SavedArticle =
        upload(
                SaveArticleResponse.serializer(),
                "/saved/upload",
                base64JsonBody(
                    bytes,
                    UploadFileRequest("", filename, idempotencyKey),
                    UploadFileRequest.serializer(),
                ),
            )
            .article

    /**
     * Imports an `.epub` as a collection named for the book, with an article per chapter. Importing
     * the same file again saves only the chapters still missing.
     */
    suspend fun importEbook(filename: String, bytes: ByteArray): ImportedEbook =
        upload(
            ImportedEbook.serializer(),
            "/collections/import-ebook",
            base64JsonBody(
                bytes,
                ImportEbookRequest("", filename),
                ImportEbookRequest.serializer(),
            ),
        )

    suspend fun summarizationAvailable(): Boolean =
        get(SummarizationAvailability.serializer(), "/summarization/available") {}.available

    /** The entry's summary as sanitized HTML, generated with the user's summary settings. */
    suspend fun summarize(entryId: String): String =
        post(
                GeneratedSummary.serializer(),
                "/summarization/generate",
                GenerateSummaryRequest(entryId),
                GenerateSummaryRequest.serializer(),
            )
            .summary

    /**
     * Changes since [cursors]. [since] holds the cursors the catch-up they're a page of started
     * from, which the server classifies entry changes against (`entriesSince`).
     */
    suspend fun syncChanges(cursors: SyncCursors?, since: SyncCursors? = null): SyncChanges =
        get(SyncChanges.serializer(), "/sync/changes") {
            cursors?.let {
                it.entries?.let { v -> parameter("entries", v) }
                it.entriesAfterId?.let { v -> parameter("entriesAfterId", v) }
                it.subscriptions?.let { v -> parameter("subscriptions", v) }
                it.tags?.let { v -> parameter("tags", v) }
                it.deletions?.let { v -> parameter("deletions", v) }
            }
            since?.let {
                it.entries?.let { v -> parameter("entriesSince", v) }
                it.entriesAfterId?.let { v -> parameter("entriesSinceAfterId", v) }
            }
        }

    private suspend fun <T> get(
        serializer: KSerializer<T>,
        path: String,
        block: HttpRequestBuilder.() -> Unit,
    ): T =
        call(serializer) {
            method = HttpMethod.Get
            url("$base$path")
            block()
        }

    private suspend fun <T, B> post(
        serializer: KSerializer<T>,
        path: String,
        body: B,
        bodySerializer: KSerializer<B>,
    ): T = send(HttpMethod.Post, serializer, path, body, bodySerializer)

    private suspend fun <T, B> send(
        method: HttpMethod,
        serializer: KSerializer<T>,
        path: String,
        body: B,
        bodySerializer: KSerializer<B>,
    ): T =
        call(serializer) {
            this.method = method
            url("$base$path")
            contentType(ContentType.Application.Json)
            setBody(ApiJson.encodeToString(bodySerializer, body))
        }

    private suspend fun <T> upload(
        serializer: KSerializer<T>,
        path: String,
        body: OutgoingContent,
    ): T =
        call(serializer) {
            method = HttpMethod.Post
            url("$base$path")
            setBody(body)
            timeout { requestTimeoutMillis = UPLOAD_TIMEOUT_MILLIS }
        }

    private suspend fun <T> call(
        serializer: KSerializer<T>,
        block: HttpRequestBuilder.() -> Unit,
    ): T = withToken { token, canRetry ->
        val response = http.request {
            block()
            bearerAuth(token)
        }
        checkAnswer(response, canRetry)
        ApiJson.decodeFromString(serializer, response.bodyAsText())
    }

    /**
     * Runs [request] with a Bearer token, and once more with a refreshed one if [check] finds the
     * server rejected the token.
     */
    private suspend fun <T> withToken(request: suspend (token: String, canRetry: Boolean) -> T): T {
        val token = auth.accessToken() ?: throw signedOut()
        try {
            return request(token, true)
        } catch (_: TokenRejected) {}
        val fresh = auth.accessToken(forceRefresh = true, rejected = token) ?: throw signedOut()
        return request(fresh, false)
    }

    private fun signedOut() = ApiException(0, "Signed out")

    /** A 401 about the token itself, while a retry with a fresh one is left. */
    private class TokenRejected : Exception()

    /**
     * Throws for an error response: [TokenRejected] for a 401 about the token if [canRetry], else
     * [ApiException]. A 401 with an app error code is about something else (e.g. the user's Google
     * account for a private Doc), not the token.
     */
    private suspend fun checkAnswer(response: HttpResponse, canRetry: Boolean) {
        if (response.status.isSuccess()) return
        // Read once: a streamed response's body can't be read again.
        val text = response.bodyAsText()
        val error = errorBody(text)
        if (
            canRetry && response.status == HttpStatusCode.Unauthorized && error.appErrorCode == null
        ) {
            throw TokenRejected()
        }
        throw ApiException(
            response.status.value,
            "HTTP ${response.status.value}: ${text.take(200)}",
            error.message,
            error.appErrorCode,
        )
    }

    private class ErrorBody(val message: String?, val appErrorCode: String?)

    /** What an error response says about itself (its tRPC error shape), if it's JSON. */
    private fun errorBody(text: String): ErrorBody {
        val json =
            runCatching { ApiJson.parseToJsonElement(text).jsonObject }.getOrNull()
                ?: return ErrorBody(null, null)
        fun JsonObject.string(key: String) = (this[key] as? JsonPrimitive)?.contentOrNull
        return ErrorBody(
            json.string("message"),
            (json["data"] as? JsonObject)?.string("appErrorCode"),
        )
    }
}
