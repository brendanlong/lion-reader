package com.lionreader.shared.account

import app.cash.sqldelight.db.SqlDriver
import com.lionreader.shared.api.ApiFailure
import com.lionreader.shared.api.LionReaderApi
import com.lionreader.shared.api.ResolvedVoice
import com.lionreader.shared.api.VoiceModels
import com.lionreader.shared.api.apiFailure
import com.lionreader.shared.auth.AppAuth
import com.lionreader.shared.auth.TokenStore
import com.lionreader.shared.data.Reader
import com.lionreader.shared.data.ReadingPositionSaver
import com.lionreader.shared.db.LionReaderDatabase
import com.lionreader.shared.narration.SpeechUnavailable
import com.lionreader.shared.sync.RetentionPolicy
import com.lionreader.shared.sync.SyncEngine
import io.ktor.client.HttpClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext

/** The chosen server: signing in to it, and its API as the signed-in user. */
class ServerConnection(
    serverUrl: String,
    http: HttpClient,
    tokens: TokenStore,
    callbackPath: String,
    now: () -> Long,
) {
    val auth = AppAuth(serverUrl, http, tokens, callbackPath, now)
    val api = LionReaderApi(http, auth)
}

/** A signed-in account's local data and the sync that maintains it. */
class AccountSession
internal constructor(
    val dbName: String,
    val connection: ServerConnection,
    confirmed: Boolean,
    driver: SqlDriver,
    retention: suspend () -> RetentionPolicy,
    private val io: CoroutineDispatcher,
    now: () -> Long,
    onLocalChange: () -> Unit,
) {
    private val _confirmed = MutableStateFlow(confirmed)

    /**
     * Whether the signed-in tokens are this account's. Not while a sign-in after an involuntary
     * sign-out hasn't yet asked /auth/me whose they are: until then, showing or syncing this
     * account could send its changes as someone else.
     */
    val confirmed: StateFlow<Boolean> = _confirmed.asStateFlow()

    internal fun confirm() {
        _confirmed.value = true
    }

    internal fun unconfirm() {
        _confirmed.value = false
    }

    private val driver = SessionDriver(driver)
    private val database = LionReaderDatabase(this.driver)
    val reader = Reader(database, now, io, onLocalChange)

    /** Doesn't switch threads, so call it on [io] (as [runBackgroundSync] does). */
    val sync = SyncEngine(connection.api, this.driver, now, retention)

    /** The lists, not the article bodies: what pulling to refresh waits for. */
    suspend fun syncLists() = withContext(io) { sync.sync(downloadContent = false) }

    private var summariesAvailable = false

    /**
     * Whether the server can summarize for this account, or null when it can't be asked (offline).
     * A yes is remembered; a no is asked again, since the user can add an AI key on the web.
     */
    suspend fun summariesAvailable(): Boolean? {
        if (summariesAvailable) return true
        return try {
            withContext(io) { sync.summariesAvailable() }.also { summariesAvailable = it }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
    }

    /** Summarizes [entryId] into its article on the device. */
    suspend fun summarize(entryId: String) = withContext(io) { sync.summarize(entryId) }

    /** Turns full content on or off for [subscriptionId], showing it in [entryId]. */
    suspend fun setFullContent(entryId: String, subscriptionId: String, enabled: Boolean) =
        withContext(io) { sync.setFullContent(entryId, subscriptionId, enabled) }

    /** Has the server fetch [entryId]'s full content if it hasn't, and downloads it. */
    suspend fun ensureFullContent(entryId: String) =
        withContext(io) { sync.ensureFullContent(entryId) }

    /** The user's changes not yet on the server, their reading positions included. */
    suspend fun unsentChanges(): Long =
        withContext(io) {
            database.outboxQueries.countStates().executeAsOne() +
                database.readingPositionQueries.countUnsent().executeAsOne()
        }

    /**
     * Brings the server's position in [entryId] onto the device, if it's newer than the device's
     * (it reaches the article through [Reader.entry]). Offline, the device's stays.
     */
    suspend fun refreshReadingPosition(entryId: String) {
        try {
            withContext(io) { sync.refreshReadingPosition(entryId) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {}
    }

    /** The account's work that outlives the screen that asked for it (cloud speech), not it. */
    val work = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    /** The reader's positions in articles as they move through them, to save. */
    val readingPositions =
        ReadingPositionSaver(work, Dispatchers.Default, now, reader::saveReadingPosition)

    /**
     * The cloud voices the server offers this account: none when it has none, or can't be reached
     * or is busy for now (cloud voices couldn't play either). It lists [model]'s [voice] while the
     * provider has it, even once it no longer offers it, so a chosen voice stays chosen. Throws
     * [SpeechUnavailable] when signed out or refused.
     */
    suspend fun cloudVoices(model: String?, voice: String?): VoiceModels =
        try {
            connection.api.voiceModels(model, voice)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            when (val why = e.apiFailure()) {
                ApiFailure.SignedOut -> throw SpeechUnavailable("Sign in to use cloud voices.")
                is ApiFailure.Rejected ->
                    throw SpeechUnavailable(why.message ?: "Cloud voices aren't available.")
                else -> VoiceModels(emptyList(), defaultModelId = "")
            }
        }

    /**
     * The cloud model and voice to narrate with: the chosen [model] and [voice] if the server still
     * offers them, else its defaults; null when [cloudVoices] has none.
     */
    suspend fun cloudVoice(model: String?, voice: String?): ResolvedVoice? =
        cloudVoices(model, voice).resolve(model, voice)

    fun close() {
        work.cancel()
        driver.close()
    }
}
