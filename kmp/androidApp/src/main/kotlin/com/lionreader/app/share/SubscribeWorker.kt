package com.lionreader.app.share

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import com.lionreader.app.SyncScheduler
import com.lionreader.app.graph
import com.lionreader.shared.account.SubscribeState
import com.lionreader.shared.account.subscribeFailure
import com.lionreader.shared.account.subscribeToFeed
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException

/**
 * Subscribes to a feed the user confirmed from its notification ([SaveNotifications.feed]), as the
 * subscribe dialog does, and updates the notification with how it went. Waits for a network; any
 * other failure is the notification's to say.
 */
class SubscribeWorker(context: Context, params: WorkerParameters) :
    CoroutineWorker(context, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext
        val link = inputData.getString(LINK) ?: return Result.failure()
        val key = SaveWorker.workName(link)
        val feedUrl = inputData.getString(FEED_URL) ?: return Result.failure()
        val title = inputData.getString(TITLE) ?: feedUrl
        val accounts = app.graph.accounts
        return try {
            val done =
                accounts.connection.value.subscribeToFeed(
                    feedUrl,
                    title,
                    accounts.account.value?.reader,
                ) {
                    SyncScheduler.syncNow(app)
                }
            when (done) {
                is SubscribeState.Subscribed ->
                    SaveNotifications.subscribed(app, key, done.title, already = false)
                is SubscribeState.AlreadySubscribed ->
                    SaveNotifications.subscribed(app, key, done.title, already = true)
                else -> {}
            }
            Result.success()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val failed =
                subscribeFailure(e, "Lion Reader couldn't subscribe to this feed.", app::isOnline)
            // Offline, it waits for a network; anything else the user can retry from the dialog
            // the notification opens, rather than a subscribe spinning on with no end.
            if (failed.canRetry && !app.isOnline()) return Result.retry()
            SaveNotifications.subscribeFailed(
                app,
                key,
                link,
                title,
                failed.message,
                failed.needsSignIn,
            )
            Result.failure()
        }
    }

    companion object {
        private const val LINK = "link"
        private const val FEED_URL = "feedUrl"
        private const val TITLE = "title"

        /** The subscribe for the link saved as [key]: one per notification, which it updates. */
        fun workName(key: String) = "subscribe:$key"

        /** Subscribes to [feedUrl], from the saved [link]; once however often it's asked. */
        fun enqueue(context: Context, link: String, feedUrl: String, title: String) {
            val request =
                OneTimeWorkRequestBuilder<SubscribeWorker>()
                    .setConstraints(
                        Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
                    )
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .setInputData(workDataOf(LINK to link, FEED_URL to feedUrl, TITLE to title))
                    .build()
            WorkManager.getInstance(context)
                .enqueueUniqueWork(
                    workName(SaveWorker.workName(link)),
                    ExistingWorkPolicy.KEEP,
                    request,
                )
        }
    }
}
