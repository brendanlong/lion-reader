package com.lionreader.app.share

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.lionreader.app.SyncScheduler
import com.lionreader.app.graph
import com.lionreader.app.isAppInForeground
import com.lionreader.shared.account.SaveOutcome
import com.lionreader.shared.account.saveFile
import com.lionreader.shared.account.saveLink
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

/**
 * Saves a shared link ([saveLink]) or file ([saveFile]) in the background, so it survives the share
 * dialog closing and waits for a network when offline, however long that takes; retries back off to
 * every few hours. The dialog follows its progress by the unique work name.
 */
class SaveWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext
        val connection = app.graph.accounts.connection.value
        val url = inputData.getString(URL)
        val path = inputData.getString(FILE)
        val filename = inputData.getString(FILENAME)
        val key = url?.let(::workName) ?: path?.let(::fileWorkName) ?: return Result.failure()
        val outcome =
            when {
                url != null -> connection.saveLink(url)
                else -> {
                    val file = File(path!!)
                    val bytes =
                        withContext(Dispatchers.IO) { file.takeIf { it.exists() }?.readBytes() }
                    if (bytes == null) {
                        SaveOutcome.Failed("The shared file is no longer available.")
                    } else {
                        // The copy is named for its bytes (CopiedFile), so every upload of the
                        // same file is one save.
                        connection
                            .saveFile(filename ?: file.name, bytes, idempotencyKey = file.name)
                            .also {
                                if (it !is SaveOutcome.Retry) {
                                    withContext(Dispatchers.IO) { file.delete() }
                                }
                            }
                    }
                }
            }
        retryMessages.update { it - id }
        // Unless something on screen is following this save, a failure or a feed is a
        // notification's to say, if the user lets us post one.
        val unwatched =
            (key !in watched.value || !isAppInForeground()) && SaveNotifications.mayPost(app)
        return when (outcome) {
            is SaveOutcome.Saved -> {
                // Bring the new article onto the device.
                SyncScheduler.syncNow(app)
                Result.success(workDataOf(TITLE to outcome.title))
            }
            is SaveOutcome.Retry -> {
                outcome.message?.let { message -> retryMessages.update { it + (id to message) } }
                Result.retry()
            }
            is SaveOutcome.Failed -> {
                val notified =
                    unwatched &&
                        SaveNotifications.saveFailed(
                            app,
                            key,
                            (url?.let { hostOf(it) ?: it } ?: filename)?.let { "“$it”" }
                                ?: "a file",
                            outcome.message,
                        )
                Result.failure(workDataOf(ERROR to outcome.message, NOTIFIED to notified))
            }
            SaveOutcome.IsFeed -> {
                val notified = unwatched && notifyFeed(key, url!!)
                Result.failure(workDataOf(FEED to true, NOTIFIED to notified))
            }
        }
    }

    /**
     * Offers to subscribe to the feed at [url], previewed so the user can tell what they'd
     * subscribe to (without a preview, the notification only opens the dialog), or says they
     * already have it. Returns whether it was posted.
     */
    private suspend fun notifyFeed(key: String, url: String): Boolean {
        val accounts = applicationContext.graph.accounts
        val preview =
            try {
                accounts.connection.value.api.previewFeed(url)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
        val known = preview?.let { accounts.account.value?.reader?.knownSubscriptionTo(it.url) }
        return if (known != null) {
            SaveNotifications.subscribed(
                applicationContext,
                key,
                known.title ?: preview.title,
                already = true,
            )
        } else SaveNotifications.feed(applicationContext, key, url, preview)
    }

    companion object {
        /**
         * The server's reason a save is waiting to retry, by work id. A retry can't carry output
         * data, so the share dialog reads it here; it's lost with the process, along with the
         * dialog.
         */
        private val retryMessages = MutableStateFlow<Map<UUID, String>>(emptyMap())

        /** The server's reason the save [id] is waiting to retry, if it gave one. */
        fun retryMessage(id: UUID): Flow<String?> = retryMessages.map { it[id] }

        const val TITLE = "title"
        const val ERROR = "error"

        /** Set on a failed save when its result went to a notification instead of the screen. */
        const val NOTIFIED = "notified"

        /**
         * The saves (by work name) that something on screen is following, each with how many things
         * are, so their results are its to show while the app is in the foreground; any other
         * save's failure or feed goes to a notification.
         */
        private val watched = MutableStateFlow<Map<String, Int>>(emptyMap())

        /** Marks the save named [workName] as shown on screen ([watched]) until [unwatch]. */
        fun watch(workName: String) {
            watched.update { it + (workName to (it[workName] ?: 0) + 1) }
        }

        fun unwatch(workName: String) {
            watched.update {
                val left = (it[workName] ?: 0) - 1
                if (left > 0) it + (workName to left) else it - workName
            }
        }

        /** Set on a failed link save whose link is a feed, to offer subscribing instead. */
        const val FEED = "feed"
        private const val URL = "url"
        private const val FILE = "file"
        private const val FILENAME = "filename"

        /**
         * The unique work name for saving [url]. Sharing it again replaces a pending save (so it
         * runs now rather than after its backoff); saving is idempotent per URL.
         */
        fun workName(url: String) = "save:$url"

        private fun fileWorkName(path: String) = "save-file:$path"

        /** Returns the job's id, to follow it by. */
        fun enqueue(context: Context, url: String): UUID =
            enqueue(context, workName(url), workDataOf(URL to url), ExistingWorkPolicy.REPLACE)

        /**
         * Queues the upload of [file] and returns its work name, which is the copy's: sharing the
         * same file again replaces a pending save, like a link's, and the server keeps it to one
         * article (see `saveFile`). A different file is a different save, wherever it came from.
         */
        fun enqueue(context: Context, file: CopiedFile): String {
            val name = fileWorkName(file.path)
            enqueue(
                context,
                name,
                workDataOf(FILE to file.path, FILENAME to file.filename),
                ExistingWorkPolicy.REPLACE,
            )
            return name
        }

        private fun enqueue(
            context: Context,
            name: String,
            input: Data,
            policy: ExistingWorkPolicy,
        ): UUID {
            val request =
                OneTimeWorkRequestBuilder<SaveWorker>()
                    .setConstraints(
                        Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                    )
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .setInputData(input)
                    .build()
            WorkManager.getInstance(context).enqueueUniqueWork(name, policy, request)
            return request.id
        }
    }
}
