package com.lionreader.app.share

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.Configuration
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import com.lionreader.shared.api.FeedPreview
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
// The real Application builds its own AppGraph and schedules WorkManager.
@Config(application = Application::class)
class SaveNotificationsTest {
    private val context: Context = ApplicationProvider.getApplicationContext()
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val link = "https://blog.example/feed.xml"
    private val key = SaveWorker.workName(link)
    private val feed = FeedPreview(url = link, title = "A Blog", siteUrl = "https://blog.example/")

    @Before
    fun setUp() {
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
        )
        shadowOf(context as Application).grantPermissions(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun posted(): Notification = shadowOf(manager).allNotifications.single()

    private fun Notification.actionTitles() = actions.orEmpty().map { it.title.toString() }

    private fun tap(action: String) {
        val intent = shadowOf(posted().actions.single { it.title == action }.actionIntent)
        SaveNotificationReceiver().onReceive(context, intent.savedIntent)
    }

    @Test
    fun aFeedWithItsPreviewCanBeSubscribedToFromTheNotificationQuietly() {
        assertTrue(SaveNotifications.feed(context, key, link, feed))

        val notification = posted()
        assertEquals(listOf("Subscribe", "Cancel"), notification.actionTitles())
        // Tapping it opens the subscribe dialog, with the preview.
        assertEquals(
            ShareActivity.subscribeIntent(context, link).action,
            shadowOf(notification.contentIntent).savedIntent.action,
        )
        assertTrue(
            manager.getNotificationChannel(notification.channelId).importance <=
                NotificationManager.IMPORTANCE_LOW
        )
    }

    @Test
    fun withoutAPreviewTheNotificationOnlyOpensTheDialog() {
        SaveNotifications.feed(context, key, link, preview = null)

        assertEquals(listOf("Cancel"), posted().actionTitles())
    }

    @Test
    fun subscribeQueuesTheSubscribeAndSaysSoInTheSameNotification() {
        SaveNotifications.feed(context, key, link, feed)

        tap("Subscribe")

        assertTrue(posted().actionTitles().isEmpty())
        val queued =
            WorkManager.getInstance(context)
                .getWorkInfosForUniqueWork(SubscribeWorker.workName(key))
        assertEquals(WorkInfo.State.ENQUEUED, queued.get().single().state)
    }

    @Test
    fun cancelRemovesTheNotification() {
        SaveNotifications.feed(context, key, link, feed)

        tap("Cancel")

        assertTrue(shadowOf(manager).allNotifications.isEmpty())
    }

    @Test
    fun withoutPermissionNothingIsPostedSoTheCallerFallsBack() {
        shadowOf(context as Application).denyPermissions(Manifest.permission.POST_NOTIFICATIONS)

        assertFalse(SaveNotifications.saveFailed(context, key, "“blog.example”", "Nope."))
        assertTrue(shadowOf(manager).allNotifications.isEmpty())
    }
}
