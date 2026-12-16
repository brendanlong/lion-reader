package com.lionreader.app.share

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.lionreader.app.MainActivity
import com.lionreader.app.R
import com.lionreader.shared.api.FeedPreview

/**
 * Says how a save that finished in the background went, when nothing on screen is showing it: a
 * link that turned out to be a feed (to subscribe to from the notification, or open the dialog),
 * and saves that failed. One notification per saved link or file ([key], its save's work name),
 * updated in place as subscribing goes on. Silent: a low-importance channel, so it waits in the
 * shade instead of interrupting.
 */
object SaveNotifications {
    private const val CHANNEL = "saves"

    /**
     * Asks for permission to post these, on Android 13+ where it's needed, when a save is left to
     * finish in the background: that's when they're useful, and when the request makes sense. Only
     * until the user first says no.
     */
    fun askPermission(activity: Activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || mayPost(activity)) return
        // Set once the user has said no: then don't ask again.
        if (activity.shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
            return
        }
        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 0)
    }

    /**
     * Offers to subscribe to the feed at [link], which was saved as [key]. With its [preview] (the
     * user can see what it is), Subscribe subscribes from the notification; tapping it always opens
     * the subscribe dialog. Returns whether it was posted.
     */
    fun feed(context: Context, key: String, link: String, preview: FeedPreview?): Boolean {
        val title = preview?.title?.ifBlank { null }
        val builder =
            builder(
                    context,
                    open = identified(ShareActivity.subscribeIntent(context, link), key),
                    key,
                )
                .setContentTitle(
                    if (title != null) "Subscribe to “$title”?" else "That link is a feed"
                )
                .setContentText(hostOf(preview?.siteUrl ?: preview?.url ?: link) ?: link)
        if (preview != null) {
            builder.addAction(
                0,
                "Subscribe",
                broadcast(
                    context,
                    key,
                    SaveNotificationReceiver.subscribeIntent(context, key, link, preview),
                ),
            )
        } else {
            builder.setContentText("Tap to see it and subscribe")
        }
        builder.addAction(
            0,
            "Cancel",
            broadcast(context, key, SaveNotificationReceiver.cancelIntent(context, key)),
        )
        return post(context, key, builder)
    }

    fun subscribing(context: Context, key: String, title: String) =
        post(
            context,
            key,
            builder(context, open = null, key)
                .setContentTitle("Subscribing to “$title”…")
                // Not ongoing: a subscribe waiting out a long outage shouldn't be stuck there.
                .setProgress(0, 0, true),
        )

    /** Subscribed, or [already] was: says so briefly. */
    fun subscribed(context: Context, key: String, title: String, already: Boolean) =
        post(
            context,
            key,
            builder(context, open = Intent(context, MainActivity::class.java), key)
                .setContentTitle(
                    if (already) "You're already subscribed to “$title”"
                    else "Subscribed to “$title”"
                )
                .setTimeoutAfter(RESULT_TIMEOUT_MILLIS),
        )

    /**
     * Subscribing to [link] failed for [message]; tapping opens the dialog to try again, or the app
     * to sign in ([needsSignIn]).
     */
    fun subscribeFailed(
        context: Context,
        key: String,
        link: String,
        title: String,
        message: String,
        needsSignIn: Boolean,
    ) =
        post(
            context,
            key,
            builder(
                    context,
                    open =
                        if (needsSignIn) Intent(context, MainActivity::class.java)
                        else identified(ShareActivity.subscribeIntent(context, link), key),
                    key,
                )
                .setContentTitle("Couldn't subscribe to “$title”")
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message)),
        )

    /**
     * Saving [what] (a link or file's name) failed for [message]. Returns whether it was posted.
     */
    fun saveFailed(context: Context, key: String, what: String, message: String): Boolean =
        post(
            context,
            key,
            builder(context, open = Intent(context, MainActivity::class.java), key)
                .setContentTitle("Couldn't save $what")
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message)),
        )

    /** Removes [key]'s notification, once the user has seen its result some other way. */
    fun cancel(context: Context, key: String) =
        NotificationManagerCompat.from(context).cancel(key, NOTIFICATION_ID)

    private fun builder(context: Context, open: Intent?, key: String): NotificationCompat.Builder {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Saved links", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Links that turned out to be feeds, and saves that failed"
            }
        )
        return NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .apply {
                if (open != null) {
                    setContentIntent(
                        PendingIntent.getActivity(
                            context,
                            0,
                            open,
                            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                        )
                    )
                }
            }
    }

    private fun broadcast(context: Context, key: String, intent: Intent): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            0,
            identified(intent, key),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    /**
     * [intent] made distinct per [key], so one notification's PendingIntent never replaces
     * another's extras: Android tells PendingIntents apart by action, data and component, not
     * extras. Not for [MainActivity], which reads its data as a link to open.
     */
    private fun identified(intent: Intent, key: String): Intent =
        intent.setData(Uri.fromParts("lionreader-save", key, null))

    // mayPost checks the permission.
    @SuppressLint("MissingPermission")
    private fun post(context: Context, key: String, builder: NotificationCompat.Builder): Boolean {
        if (!mayPost(context)) return false
        NotificationManagerCompat.from(context).notify(key, NOTIFICATION_ID, builder.build())
        return true
    }

    /** Whether these can be posted: the permission (Android 13+), and notifications on. */
    fun mayPost(context: Context): Boolean =
        (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    /** Notifications are told apart by their tag (the key); the id is the same for all. */
    private const val NOTIFICATION_ID = 1

    /** How long a "Subscribed" notification stays: it's only confirmation. */
    private const val RESULT_TIMEOUT_MILLIS = 60_000L
}
