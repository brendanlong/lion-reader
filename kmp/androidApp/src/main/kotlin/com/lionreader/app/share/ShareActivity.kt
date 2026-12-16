package com.lionreader.app.share

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.lionreader.app.MainActivity
import com.lionreader.app.graph
import com.lionreader.app.ui.LionReaderTheme
import com.lionreader.shared.account.FeedSubscriber
import com.lionreader.shared.links.MAX_LINK_LENGTH
import com.lionreader.shared.links.sharedLink
import kotlinx.coroutines.flow.map

/**
 * The share-sheet target: saves the shared link or file (see [SaveWorker]) and shows how that goes
 * in a small dialog over the app it was shared from. A link that's a feed offers to subscribe
 * instead ([SubscribeModel]), as does [subscribeIntent], for a link saved from within the app.
 */
class ShareActivity : ComponentActivity() {
    private val fileShare: FileShareModel by viewModels()
    private val subscribe: SubscribeModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val send = intent.takeIf { it.action == Intent.ACTION_SEND }
        // A link already found to be a feed (subscribeIntent): offer to subscribe, not save.
        val subscribeOnly = intent.action == ACTION_SUBSCRIBE
        // A CharSequence per the docs; some apps send styled text.
        val link =
            if (subscribeOnly) sharedLink(intent.getStringExtra(EXTRA_URL))
            else send?.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().let(::sharedLink)
        // A link wins: apps attach a preview image to the links they share.
        val file =
            if (link != null) null
            else
                send?.let {
                    IntentCompat.getParcelableExtra(it, Intent.EXTRA_STREAM, Uri::class.java)
                }
        val tooLong = link != null && link.length > MAX_LINK_LENGTH
        val signedIn = graph.accounts.connection.value.auth.signedIn.value
        // Only once: a recreated dialog (rotation) follows the same work.
        if (link != null && !tooLong && signedIn) {
            if (subscribeOnly) {
                // This dialog takes over from the notification that may have opened it.
                SaveNotifications.cancel(this, SaveWorker.workName(link))
                subscribe.start(link)
            } else if (savedInstanceState == null) SaveWorker.enqueue(this, link)
        }
        if (file != null && signedIn) fileShare.start(file, send?.type)
        setContent {
            val settings by graph.currentSettings.collectAsStateWithLifecycle()
            val subscriber by subscribe.subscriber.collectAsStateWithLifecycle()
            LionReaderTheme(settings.theme) {
                val feed = subscriber
                when {
                    feed != null -> SubscribeDialog(feed)
                    file == null && link == null ->
                        Message("There's no link to save in what was shared.")
                    tooLong -> Message("That link is too long to save.")
                    !signedIn ->
                        Message(
                            if (subscribeOnly) "Sign in to Lion Reader to subscribe."
                            else
                                "Sign in to Lion Reader to save ${if (file != null) "files" else "links"}.",
                            action = "Open Lion Reader" to ::openApp,
                        )
                    link != null ->
                        Progress(SaveWorker.workName(link), "link") { subscribe.start(link) }
                    else -> FileProgress()
                }
            }
        }
    }

    @Composable
    private fun FileProgress() {
        val state by fileShare.state.collectAsStateWithLifecycle()
        when (val current = state) {
            FileShareState.Opening ->
                Message(
                    "Opening the file… Closing this now cancels saving it.",
                    onClose = {
                        fileShare.cancelOpening()
                        finish()
                    },
                )
            FileShareState.Copying -> Message("Saving…")
            is FileShareState.Failed -> Message(current.message)
            is FileShareState.Saving -> Progress(current.workName, "file")
        }
    }

    /**
     * Follows the [SaveWorker] job named [workName], which saves a [what] ("link" or "file"), and
     * calls [onFeed] if the link turns out to be a feed.
     */
    @Composable
    private fun Progress(workName: String, what: String, onFeed: () -> Unit = {}) {
        val work by
            remember(workName) {
                    WorkManager.getInstance(this).getWorkInfosForUniqueWorkFlow(workName).map {
                        it.lastOrNull()
                    }
                }
                .collectAsStateWithLifecycle(null)
        // While it's on screen, this dialog says how the save went, not a notification.
        DisposableEffect(workName) {
            SaveWorker.watch(workName)
            onDispose { SaveWorker.unwatch(workName) }
        }
        val info = work
        val waiting =
            info?.state == WorkInfo.State.ENQUEUED && (info.runAttemptCount > 0 || !isOnline())
        // Left to finish in the background: that's when a notification of how it went helps.
        LaunchedEffect(waiting) { if (waiting) SaveNotifications.askPermission(this@ShareActivity) }
        // A result posted while this was in the background is shown here now.
        LaunchedEffect(info?.state?.isFinished) {
            if (info?.state?.isFinished == true)
                SaveNotifications.cancel(this@ShareActivity, workName)
        }
        when (info?.state) {
            WorkInfo.State.SUCCEEDED -> {
                val title = info.outputData.getString(SaveWorker.TITLE)
                CloseSoon(::finish)
                Message(if (title != null) "Saved “$title”." else "Saved.")
            }
            WorkInfo.State.FAILED if info.outputData.getBoolean(SaveWorker.FEED, false) -> {
                LaunchedEffect(Unit) { onFeed() }
                Message("Saving…")
            }
            WorkInfo.State.FAILED ->
                Message(
                    info.outputData.getString(SaveWorker.ERROR)
                        ?: "Lion Reader couldn't save this $what."
                )
            WorkInfo.State.ENQUEUED if info.runAttemptCount > 0 -> {
                val reason by
                    remember(info.id) { SaveWorker.retryMessage(info.id) }
                        .collectAsStateWithLifecycle(null)
                Message(
                    reason?.let { "$it Lion Reader will keep trying in the background." }
                        ?: "Couldn't reach Lion Reader. It'll keep trying in the background."
                )
            }
            WorkInfo.State.ENQUEUED if !isOnline() ->
                Message("You're offline. The $what will be saved when you're back online.")
            WorkInfo.State.CANCELLED -> LaunchedEffect(Unit) { finish() }
            else -> Message("Saving…")
        }
    }

    @Composable
    private fun Message(
        text: String,
        action: Pair<String, () -> Unit>? = null,
        onClose: () -> Unit = ::finish,
    ) {
        ShareDialog(
            title = "Save to Lion Reader",
            confirm = action?.let { DialogButton(it.first, onClick = it.second) },
            onClose = onClose,
        ) {
            Text(text)
        }
    }

    @Composable
    private fun SubscribeDialog(subscriber: FeedSubscriber) {
        val state by subscriber.state.collectAsStateWithLifecycle()
        SubscribeDialog(
            state,
            onSubscribe = subscriber::subscribe,
            onRetry = subscriber::retry,
            onOpenApp = ::openApp,
            onClose = ::finish,
        )
    }

    private fun openApp() {
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    companion object {
        private const val ACTION_SUBSCRIBE = "com.lionreader.app.action.SUBSCRIBE"
        private const val EXTRA_URL = "url"

        /** Opens the dialog to subscribe to [url], a link the server said is a feed. */
        fun subscribeIntent(context: Context, url: String): Intent =
            Intent(context, ShareActivity::class.java)
                .setAction(ACTION_SUBSCRIBE)
                .putExtra(EXTRA_URL, url)
    }
}
