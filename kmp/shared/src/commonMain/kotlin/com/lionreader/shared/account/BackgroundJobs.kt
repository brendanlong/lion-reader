package com.lionreader.shared.account

import com.lionreader.shared.api.ApiException
import com.lionreader.shared.api.ApiFailure
import com.lionreader.shared.api.AppErrorCodes
import com.lionreader.shared.api.apiFailure
import com.lionreader.shared.links.isEbookFilename
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext

/** How a background sync went, for the platform's job scheduler. */
enum class SyncOutcome {
    DONE,
    /** Try again later, after a backoff. */
    RETRY,
    /** Give up: signed out, or the app needs updating. */
    FAILED,
}

/**
 * A background sync: a [full] one (article bodies included), or just sending the outbox. Only for
 * an account whose tokens are known to be its. Anything but signing out or the server asking for an
 * app update is tried again later.
 */
suspend fun Accounts.runBackgroundSync(full: Boolean, io: CoroutineDispatcher): SyncOutcome {
    val session = account.value ?: return SyncOutcome.DONE
    if (!session.connection.auth.signedIn.value || !session.confirmed.value) {
        return SyncOutcome.DONE
    }
    return try {
        // SyncEngine doesn't leave the caller's thread, and it's database work.
        withContext(io) { if (full) session.sync.sync() else session.sync.flushOutbox() }
        SyncOutcome.DONE
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        when (e.apiFailure()) {
            ApiFailure.SignedOut,
            is ApiFailure.UpdateRequired -> SyncOutcome.FAILED
            else -> SyncOutcome.RETRY
        }
    }
}

/** How saving a shared link or file went. */
sealed interface SaveOutcome {
    /** Saved; the caller syncs to bring it onto the device. */
    data class Saved(val title: String?) : SaveOutcome

    /**
     * Try again later, after a backoff. [message] is the server's reason to wait, when it gave one
     * (a plan quota's "try again in N minutes").
     */
    data class Retry(val message: String?) : SaveOutcome

    /** Give up, saying why. */
    data class Failed(val message: String) : SaveOutcome

    /** The link is a feed, not an article: the user can subscribe to it instead. */
    data object IsFeed : SaveOutcome
}

/**
 * Saves a shared link to the account, for a background job that waits for a network. It only gives
 * up when the server rejects the link or the user isn't signed in; anything else, an app update the
 * server asks for included, is tried again (saving a URL twice just updates the article).
 */
suspend fun ServerConnection.saveLink(url: String): SaveOutcome =
    save("Lion Reader couldn't save this link.") { api.saveArticle(url).title }

/**
 * Saves a shared file (`uploadFile`) the way [saveLink] saves a link, or imports an ebook as a
 * collection (`importEbook`), whose title is the collection's. [idempotencyKey] stands in for the
 * URL that makes saving a link idempotent: the same share uploaded again (a retry after a lost
 * response) returns the article already saved. An ebook needs none: importing the same file again
 * saves only the chapters still missing.
 */
suspend fun ServerConnection.saveFile(
    filename: String,
    bytes: ByteArray,
    idempotencyKey: String,
): SaveOutcome =
    if (isEbookFilename(filename)) {
        save("Lion Reader couldn't import this ebook.") {
            api.importEbook(filename, bytes).subscription.title
        }
    } else {
        save("Lion Reader couldn't save this file.") {
            api.uploadFile(filename, bytes, idempotencyKey).title
        }
    }

private suspend fun ServerConnection.save(
    rejected: String,
    request: suspend () -> String?,
): SaveOutcome {
    if (!auth.signedIn.value) return SaveOutcome.Failed(SIGN_IN_TO_SAVE)
    return try {
        SaveOutcome.Saved(request())
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        if ((e as? ApiException)?.appErrorCode == AppErrorCodes.URL_IS_FEED)
            return SaveOutcome.IsFeed
        when (val why = e.apiFailure()) {
            ApiFailure.SignedOut -> SaveOutcome.Failed(SIGN_IN_TO_SAVE)
            // Kept for the updated app to send.
            is ApiFailure.UpdateRequired -> SaveOutcome.Retry(why.message)
            is ApiFailure.Rejected -> SaveOutcome.Failed(why.message ?: rejected)
            else -> SaveOutcome.Retry(why.message)
        }
    }
}

private const val SIGN_IN_TO_SAVE = "Sign in to Lion Reader to save."
