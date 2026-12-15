package com.lionreader.shared.account

import app.cash.sqldelight.driver.jdbc.sqlite.JdbcSqliteDriver
import com.lionreader.shared.api.FeedPreview
import com.lionreader.shared.api.FeedPreviewEntry
import com.lionreader.shared.data.AppSchema
import com.lionreader.shared.data.Reader
import com.lionreader.shared.db.LionReaderDatabase
import com.lionreader.shared.sync.FakeServer
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest

class FeedSubscriberTest {
    private val server = FakeServer()
    private val db =
        LionReaderDatabase(
            JdbcSqliteDriver(JdbcSqliteDriver.IN_MEMORY).also { AppSchema.create(it) }
        )
    private val reader = Reader(db, { 0L }, Dispatchers.Unconfined) {}
    private var online = true
    private var syncs = 0

    // The link shared, and the feed it is (its own URL differs, as a page linking a feed's does).
    private val shared = "https://blog.example/"
    private val feed =
        FeedPreview(
            url = "https://blog.example/feed.xml",
            title = "A Blog",
            sampleEntries = listOf(FeedPreviewEntry("First post")),
        )

    init {
        server.feeds[shared] = feed
    }

    private fun CoroutineScope.subscriber() =
        FeedSubscriber(shared, server.connection(), reader, this, { online }) { syncs++ }

    private suspend fun FeedSubscriber.settled(): SubscribeState = state.first {
        it != SubscribeState.LoadingPreview && !(it is SubscribeState.Ready && it.subscribing)
    }

    private fun subscribeRequests() =
        server.requests.count {
            it.url.encodedPath.endsWith("/subscriptions") && it.method == HttpMethod.Post
        }

    @Test
    fun subscribesToThePreviewedFeedOnceConfirmed() = runTest {
        val subscriber = subscriber()
        assertEquals(SubscribeState.Ready(feed), subscriber.settled())
        assertEquals(0, subscribeRequests())

        subscriber.subscribe()
        subscriber.subscribe()

        assertEquals(SubscribeState.Subscribed("A Blog"), subscriber.settled())
        assertEquals(listOf(feed.url), server.subscriptions.map { it.url })
        assertEquals(1, subscribeRequests())
        assertEquals(1, syncs)
    }

    @Test
    fun aFeedTheDeviceHasIsAlreadySubscribedWithoutAsking() = runTest {
        db.subscriptionQueries.upsertSubscription("sub-9", "My Blog", feed.url, "A Blog", "web", 0)

        assertEquals(SubscribeState.AlreadySubscribed("My Blog"), subscriber().settled())
        assertEquals(0, subscribeRequests())
    }

    @Test
    fun theServerReturningASubscriptionTheDeviceHasIsAlreadySubscribed() = runTest {
        // Stored under another URL (a redirect), so only its id gives it away.
        db.subscriptionQueries.upsertSubscription(
            "sub-1",
            "A Blog",
            "https://old",
            "A Blog",
            "web",
            0,
        )
        val subscriber = subscriber()
        subscriber.settled()

        subscriber.subscribe()

        assertEquals(SubscribeState.AlreadySubscribed("A Blog"), subscriber.settled())
        assertEquals(0, syncs)
    }

    @Test
    fun aRejectedPreviewSaysWhyAndOffersNoRetry() = runTest {
        server.feeds.clear()

        assertEquals(
            SubscribeState.Failed("No feed found at this URL"),
            subscriber().settled(),
        )
    }

    @Test
    fun retryingAfterGoingOfflineSubscribesAgain() = runTest {
        val subscriber = subscriber()
        subscriber.settled()
        online = false
        server.subscribeError = HttpStatusCode.RequestTimeout to "{}"

        subscriber.subscribe()
        assertEquals(
            SubscribeState.Failed(
                "You're offline. Connect and try again to subscribe.",
                canRetry = true,
            ),
            subscriber.settled(),
        )

        online = true
        server.subscribeError = null
        subscriber.retry()

        assertEquals(SubscribeState.Subscribed("A Blog"), subscriber.settled())
        // It retried the subscribe, not the preview.
        assertEquals(2, subscribeRequests())
        assertEquals(1, server.requests.count { it.url.encodedPath.endsWith("/feeds/preview") })
    }
}
