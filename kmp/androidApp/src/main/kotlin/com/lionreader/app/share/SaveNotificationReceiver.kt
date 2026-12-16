package com.lionreader.app.share

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.lionreader.shared.api.FeedPreview

/** The buttons on a [SaveNotifications.feed] notification: Subscribe and Cancel. */
class SaveNotificationReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val key = intent.getStringExtra(EXTRA_KEY) ?: return
        when (intent.action) {
            ACTION_SUBSCRIBE -> {
                val link = intent.getStringExtra(EXTRA_LINK) ?: return
                val feedUrl = intent.getStringExtra(EXTRA_FEED_URL) ?: return
                val title = intent.getStringExtra(EXTRA_TITLE) ?: feedUrl
                SaveNotifications.subscribing(context, key, title)
                SubscribeWorker.enqueue(context, key, link, feedUrl, title)
            }
            ACTION_CANCEL -> SaveNotifications.cancel(context, key)
        }
    }

    companion object {
        private const val ACTION_SUBSCRIBE = "com.lionreader.app.action.SUBSCRIBE_FROM_NOTIFICATION"
        private const val ACTION_CANCEL = "com.lionreader.app.action.CANCEL_NOTIFICATION"
        private const val EXTRA_KEY = "key"
        private const val EXTRA_LINK = "link"
        private const val EXTRA_FEED_URL = "feedUrl"
        private const val EXTRA_TITLE = "title"

        fun subscribeIntent(
            context: Context,
            key: String,
            link: String,
            feed: FeedPreview,
        ): Intent =
            Intent(context, SaveNotificationReceiver::class.java)
                .setAction(ACTION_SUBSCRIBE)
                .putExtra(EXTRA_KEY, key)
                .putExtra(EXTRA_LINK, link)
                .putExtra(EXTRA_FEED_URL, feed.url)
                .putExtra(EXTRA_TITLE, feed.title.ifBlank { feed.url })

        fun cancelIntent(context: Context, key: String): Intent =
            Intent(context, SaveNotificationReceiver::class.java)
                .setAction(ACTION_CANCEL)
                .putExtra(EXTRA_KEY, key)
    }
}
