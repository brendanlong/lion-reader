package com.lionreader.shared.sync

import app.cash.sqldelight.db.QueryResult
import app.cash.sqldelight.driver.jdbc.sqlite.JdbcSqliteDriver
import com.lionreader.shared.api.ApiException
import com.lionreader.shared.api.COLLECTION_TYPE
import com.lionreader.shared.api.EntryMetadata
import com.lionreader.shared.api.EventEntry
import com.lionreader.shared.api.FullEntry
import com.lionreader.shared.api.ServerLimits
import com.lionreader.shared.api.Subscription
import com.lionreader.shared.api.SyncEvent
import com.lionreader.shared.api.TagRef
import com.lionreader.shared.data.AppSchema
import com.lionreader.shared.data.FullContent
import com.lionreader.shared.data.ListScope
import com.lionreader.shared.data.ListSort
import com.lionreader.shared.data.Reader
import com.lionreader.shared.data.Sortable
import com.lionreader.shared.db.LionReaderDatabase
import io.ktor.http.HttpStatusCode
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Instant
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

private val NOW = Instant.parse("2026-09-29T12:00:00Z").toEpochMilliseconds()
private const val DAY = 24L * 60 * 60 * 1000

class SyncEngineTest {
    private val driver = JdbcSqliteDriver(JdbcSqliteDriver.IN_MEMORY)
    private val db = LionReaderDatabase(driver).also { AppSchema.create(driver) }
    private val server = FakeServer()
    private var clock = NOW
    private var policy = RetentionPolicy()
    private val engine = SyncEngine(server.api(), driver, { clock }, { policy })
    private val reader = Reader(db, { clock }, Dispatchers.Unconfined) {}

    @AfterTest fun close() = driver.close()

    private fun entry(
        id: String,
        ageDays: Long = 1,
        read: Boolean = false,
        starred: Boolean = false,
        subscriptionId: String? = "sub-1",
        type: String = "web",
    ) =
        FullEntry(
            id = id,
            subscriptionId = subscriptionId,
            subscriptionIds = listOfNotNull(subscriptionId),
            type = type,
            title = "Title $id",
            publishedAt = Instant.fromEpochMilliseconds(NOW - ageDays * DAY).toString(),
            fetchedAt = Instant.fromEpochMilliseconds(NOW - ageDays * DAY).toString(),
            read = read,
            starred = starred,
            content = "<p>Body $id</p>",
        )

    /** A saved article, as the server sends it: its subscription is Saved. */
    private fun saved(id: String, ageDays: Long = 1, read: Boolean = false) =
        entry(id, ageDays, read, subscriptionId = SAVED_SUBSCRIPTION, type = "saved")

    private fun subscription(id: String, title: String? = null, tags: List<TagRef> = emptyList()) =
        Subscription(id, type = "web", title = title, originalTitle = title, tags = tags)

    private fun serve(vararg entries: FullEntry) {
        entries.forEach { server.entries[it.id] = it }
    }

    private suspend fun timeline(
        scope: ListScope = ListScope.All,
        unreadOnly: Boolean = false,
        oldestFirst: Boolean = false,
        limit: Long = 1000,
        sort: ListSort = if (oldestFirst) ListSort.OLDEST else ListSort.NEWEST,
    ) = reader.timeline(scope, unreadOnly, sort, emptySet(), limit).first().map { it.id }

    private fun minutesAgo(minutes: Int) =
        Instant.fromEpochMilliseconds(NOW - minutes * 60_000L).toString()

    @Test
    fun bootstrapDownloadsTheWindowAndBodies() = runTest {
        server.subscriptions += subscription("sub-1", title = "Feed")
        serve(
            entry("a", ageDays = 1),
            entry("b", ageDays = 2, read = true),
            entry("c", ageDays = 3),
        )

        engine.sync()

        assertEquals(listOf("a", "b", "c"), timeline())
        assertEquals(listOf("a", "c"), timeline(unreadOnly = true))
        assertEquals("<p>Body a</p>", reader.entry("a").first()?.content)
        val nav = reader.navigation().first()
        assertEquals(listOf("Feed"), nav.subscriptions.map { it.title })
        assertEquals(2, nav.subscriptions.single().unread)
    }

    @Test
    fun bootstrapSavesEachPageAndResumesAfterAFailure() = runTest {
        // 250 entries, newest first: pages of 100, the second page fails once.
        repeat(250) {
            serve(entry("e%03d".format(it), ageDays = 0).copy(publishedAt = minutesAgo(it)))
        }
        server.entryPageFailures += 2

        assertFailsWith<Exception> { engine.sync(downloadContent = false) }
        // The first page — the newest entries — is already on the device.
        assertEquals((0 until 100).map { "e%03d".format(it) }, timeline())
        assertTrue(
            db.appMetadataQueries.selectValue("bootstrap_cursors").executeAsOneOrNull() != null
        )

        engine.sync(downloadContent = false)
        assertEquals(250, timeline().size)
        // Resumed with the first attempt's start cursors rather than new ones.
        assertEquals(
            1,
            server.requests.count {
                it.url.encodedPath.endsWith("/sync/changes") && it.url.parameters.isEmpty()
            },
        )
    }

    @Test
    fun localChangesShowImmediatelyAndAreSentWithTheirTime() = runTest {
        serve(entry("a"), entry("b"))
        engine.sync()
        server.subscriptions += subscription("sub-1")

        clock = NOW + 5_000
        reader.setRead(listOf("a"), true)
        reader.setStarred("b", true)

        assertEquals(listOf("b"), timeline(unreadOnly = true))
        assertEquals(listOf("b"), timeline(ListScope.Starred))

        clock = NOW + 60_000
        engine.flushOutbox()

        val markRead = server.markReadRequests.single()
        assertEquals(listOf("a"), markRead.entries.map { it.id })
        assertEquals("2026-09-29T12:00:05Z", markRead.entries.single().changedAt)
        assertEquals("2026-09-29T12:01:00Z", markRead.clientSentAt)
        assertEquals(listOf("b"), server.starRequests.single().entries.map { it.id })
        assertEquals(0, db.outboxQueries.countStates().executeAsOne())
        // The server's answer is now the local state.
        assertEquals(true, reader.entry("a").first()?.read)
    }

    @Test
    fun recentlyReadIsTheServersOrderWithUnsentChangesOnTop() = runTest {
        // Recently read on the server, but older than its window: still shown.
        serve(
            entry("old", ageDays = 400, read = true).copy(readChangedAt = minutesAgo(10)),
            entry("a", read = true).copy(readChangedAt = minutesAgo(30)),
            entry("b", read = true).copy(readChangedAt = minutesAgo(20)),
            entry("c"),
        )
        engine.sync()
        assertEquals(listOf("old", "b", "a"), timeline(ListScope.RecentlyRead))

        // Offline: the device's own changes are newer than anything the server said.
        clock = NOW + 1_000
        reader.setRead(listOf("c"), true)
        clock = NOW + 2_000
        reader.setRead(listOf("a"), false)
        assertEquals(listOf("a", "c", "old", "b"), timeline(ListScope.RecentlyRead))

        // Sent, the order holds: the server's acknowledgement records the times.
        engine.flushOutbox()
        assertEquals(listOf("a", "c", "old", "b"), timeline(ListScope.RecentlyRead))
    }

    @Test
    fun recentlyReadPagesBackThroughTheWindowThenUntilWhatItSawLastTime() = runTest {
        repeat(150) {
            serve(
                entry("r%03d".format(it), ageDays = 400, read = true)
                    .copy(readChangedAt = minutesAgo(it))
            )
        }
        val longAgo = Instant.fromEpochMilliseconds(NOW - 400 * DAY).toString()
        serve(entry("before", ageDays = 400, read = true).copy(readChangedAt = longAgo))
        fun limits() =
            server.requests
                .filter { it.url.parameters["sortBy"] == "readChanged" }
                .map { it.url.parameters["limit"] }

        engine.sync(downloadContent = false)
        // Read before the window: retention would drop it.
        val all = (0 until 150).map { "r%03d".format(it) }
        assertEquals(all, timeline(ListScope.RecentlyRead))
        assertEquals(listOf("20", "100", "100"), limits())

        // Read again elsewhere, which isn't a change to sync: the refresh brings them.
        val reread = (149 downTo 120).map { "r%03d".format(it) }
        reread.forEachIndexed { i, id ->
            server.entries[id] =
                server.entries.getValue(id).copy(readChangedAt = minutesAgo(-30 + i))
        }
        engine.sync(downloadContent = false)
        assertEquals(reread + all.take(120), timeline(ListScope.RecentlyRead))
        assertEquals(listOf("20", "100", "100", "20", "100"), limits())

        // Nothing new: one short page.
        engine.sync(downloadContent = false)
        assertEquals(listOf("20", "100", "100", "20", "100", "20"), limits())
    }

    @Test
    fun unreadCountsAreTheDevicesOwnIncludingUnsentChanges() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"), entry("b"))
        engine.sync()

        reader.setRead(listOf("a"), true)

        val nav = reader.navigation().first()
        assertEquals(1, nav.allUnread)
        assertEquals(1, nav.subscriptions.single().unread)
    }

    @Test
    fun unreadEntriesOutsideTheWindowAreNotCounted() = runTest {
        policy = RetentionPolicy(windowDays = 3)
        server.subscriptions += subscription("sub-1")
        serve(entry("recent"), entry("old", ageDays = 10))

        engine.sync()

        assertEquals(1, reader.navigation().first().allUnread)
    }

    @Test
    fun aChangeMadeWhileItsFlushIsInFlightIsKept() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)
        server.duringStateWrite = {
            server.duringStateWrite = null
            clock += 1_000
            reader.setRead(listOf("a"), false)
        }

        engine.flushOutbox()

        // The newer change survives the older one's successful send.
        assertEquals(1, db.outboxQueries.countStates().executeAsOne())
        assertEquals(false, reader.entry("a").first()?.read)
    }

    @Test
    fun starredCountFollowsUnsentStarAndReadChanges() = runTest {
        serve(entry("a"), entry("b", starred = true))
        engine.sync()
        assertEquals(1, reader.navigation().first().starredUnread)

        reader.setStarred("a", true)
        assertEquals(2, reader.navigation().first().starredUnread)

        reader.setRead(listOf("b"), true)
        assertEquals(1, reader.navigation().first().starredUnread)
    }

    @Test
    fun aFailedFollowUpFetchRetriesTheWholePage() = runTest {
        engine.sync()
        server.entries["s"] = entry("s", starred = true)
        server.queueChanges(
            events = listOf(server.stateChanged("s", read = true, starred = true)),
            times = 2,
        )
        server.batchFailure = HttpStatusCode.ServiceUnavailable

        assertFailsWith<Exception> { engine.sync(downloadContent = false) }
        engine.sync(downloadContent = false)

        assertEquals(listOf("s"), timeline(ListScope.Starred))
    }

    @Test
    fun anEditLeavesTheOldBodyInPlace() = runTest {
        serve(entry("a"))
        engine.sync()
        server.entries["a"] = entry("a").copy(content = "<p>Revised</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )

        engine.sync(downloadContent = false)

        assertEquals("<p>Body a</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun outdatedBodiesAreReplacedPastTheContentBudget() = runTest {
        serve(entry("a"))
        engine.sync()
        // Full, with the one body.
        policy = RetentionPolicy(contentBudgetBytes = bodySize("a"))
        server.entries["a"] = entry("a").copy(content = "<p>Body A</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )

        engine.sync()

        assertEquals("<p>Body A</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun aReadEntrysOutdatedBodyIsDownloadedAgainInTheBackground() = runTest {
        // Read entries' bodies aren't downloaded in the background; this one was opened.
        serve(entry("a", read = true))
        engine.sync()
        engine.ensureContent("a")
        server.entries["a"] = entry("a", read = true).copy(content = "<p>Revised</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )

        engine.sync()

        assertEquals("<p>Revised</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun transientFailureKeepsTheChange() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)

        server.stateWriteFailure = HttpStatusCode.ServiceUnavailable
        assertFailsWith<Exception> { engine.flushOutbox() }
        assertEquals(1, db.outboxQueries.countStates().executeAsOne())

        server.stateWriteFailure = null
        engine.flushOutbox()
        assertEquals(0, db.outboxQueries.countStates().executeAsOne())
    }

    @Test
    fun rejectedChangeIsDroppedInsteadOfBlockingTheQueue() = runTest {
        serve(entry("a"), entry("b"))
        engine.sync()
        reader.setRead(listOf("a"), true)

        server.stateWriteFailure = HttpStatusCode.BadRequest
        engine.flushOutbox()

        assertEquals(0, db.outboxQueries.countStates().executeAsOne())
    }

    @Test
    fun aChangeTheAppMustUpdateToSendIsKept() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)

        server.stateWriteFailure = HttpStatusCode.Forbidden
        server.stateWriteFailureBody = UPDATE_REQUIRED_BODY
        assertFailsWith<ApiException> { engine.flushOutbox() }

        assertEquals(1, db.outboxQueries.countStates().executeAsOne())
    }

    @Test
    fun anEntryGoneFromTheServerGoesWithThePullAfterASend() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)
        server.entries.remove("a")
        server.queueChanges(deletions = listOf("a"))

        engine.flushOutbox()

        assertNull(reader.entry("a").first())
    }

    @Test
    fun aSendsAnswerLeavingAnEntryOutDoesntRemoveIt() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)
        // Out of the answer, but no deletion reported (as when a sync meanwhile brought it back):
        // what the pull reports decides, in order.
        server.entries.remove("a")

        engine.flushOutbox()

        assertNotNull(reader.entry("a").first())
    }

    @Test
    fun pullAppliesEventsAndDeletions() = runTest {
        serve(entry("a"), entry("b"))
        engine.sync()
        server.queueChanges(
            events =
                listOf(
                    server.newEntry(
                        entryId = "c",
                        subscriptionId = "sub-1",
                        entry =
                            EventEntry(
                                type = "web",
                                title = "New",
                                fetchedAt = "2026-09-29T11:00:00Z",
                            ),
                    ),
                    server.stateChanged(
                        entryId = "a",
                        read = true,
                        starred = true,
                    ),
                ),
            deletions = listOf("b"),
        )

        engine.sync(downloadContent = false)

        assertEquals(listOf("c", "a"), timeline())
        assertEquals(listOf("a"), timeline(ListScope.Starred))
        assertEquals(1, reader.navigation().first().allUnread)
    }

    @Test
    fun aNewEntryEventForAnEntryOnTheDeviceReplacesItsBody() = runTest {
        // Created after the bootstrap's start cursor, so the device lists it
        // (and downloads its body) before the pull reports it as new — by
        // which time it may have been edited (#1680).
        serve(entry("a"))
        engine.sync()
        serve(entry("a").copy(content = "<p>Edited</p>"))
        server.queueChanges(
            events =
                listOf(
                    server.newEntry(
                        entryId = "a",
                        subscriptionId = "sub-1",
                        entry =
                            EventEntry(
                                type = "web",
                                title = "Title a",
                                fetchedAt = "2026-09-28T12:00:00Z",
                            ),
                    )
                )
        )

        engine.sync()

        assertEquals("<p>Edited</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun aDownloadAnEditOvertakesIsKeptUntilTheNewBodyReplacesIt() = runTest {
        serve(entry("a"))
        engine.sync(downloadContent = false)

        // Opening it: the entry is edited while its body downloads, so the
        // download's answer is of the old text.
        server.duringBatch = {
            server.duringBatch = null
            server.queueChanges(
                events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Edited")))
            )
            engine.sync(downloadContent = false)
        }
        assertTrue(engine.ensureContent("a"))
        assertEquals("<p>Body a</p>", reader.entry("a").first()?.content)

        serve(entry("a").copy(content = "<p>Edited</p>"))
        engine.sync()
        assertEquals("<p>Edited</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun unknownEventTypesAreSkipped() = runTest {
        engine.sync()
        server.changes.addLast(
            com.lionreader.shared.api.SyncChanges(
                events =
                    listOf(
                        kotlinx.serialization.json.buildJsonObject {
                            put("type", kotlinx.serialization.json.JsonPrimitive("from_the_future"))
                        }
                    ),
                hasMore = false,
                cursors = server.cursors,
                deletions = emptyList(),
                resyncRequired = false,
            )
        )

        engine.sync(downloadContent = false)
    }

    @Test
    fun unsubscribingDropsUnstarredEntriesOfThatFeed() = runTest {
        serve(entry("a"), entry("b", starred = true))
        engine.sync()
        server.queueChanges(events = listOf(SyncEvent.SubscriptionDeleted("sub-1")))

        engine.sync(downloadContent = false)

        assertEquals(listOf("b"), timeline())
    }

    /** sub-1 and the collection col-1 tagged t-1; col-1 holds a (of sub-1) and c (of no feed). */
    private fun serveCollection(cAgeDays: Long = 3) {
        val tag = TagRef("t-1", "Tag")
        server.subscriptions += subscription("sub-1", title = "Feed", tags = listOf(tag))
        server.subscriptions +=
            Subscription("col-1", type = COLLECTION_TYPE, title = "Col", tags = listOf(tag))
        serve(
            entry("a"),
            entry("b", ageDays = 2),
            entry("c", ageDays = cAgeDays, subscriptionId = null),
        )
        server.collections["col-1"] = mutableSetOf("a", "c")
    }

    private suspend fun unread(scope: ListScope) = timeline(scope, unreadOnly = true)

    @Test
    fun aCollectionListsAndCountsItsArticles() = runTest {
        serveCollection()

        engine.sync()

        assertEquals(listOf("a", "c"), timeline(ListScope.Subscription("col-1")))
        assertEquals(listOf("a", "b"), timeline(ListScope.Subscription("sub-1")))
        assertEquals(listOf("a", "b", "c"), timeline(ListScope.Tag("t-1")))
        assertEquals("<p>Body c</p>", reader.entry("c").first()?.content)
        val nav = reader.navigation().first()
        assertEquals(2, nav.subscriptions.single { it.id == "col-1" }.unread)
        // a is in both of the tag's subscriptions and counts once.
        assertEquals(3, nav.tags.single().unread)
        assertEquals(listOf("a", "c"), reader.unreadIds(ListScope.Subscription("col-1")).sorted())
    }

    @Test
    fun syncFollowsArticlesJoiningAndLeavingACollection() = runTest {
        serveCollection()
        engine.sync()

        server.collections["col-1"] = mutableSetOf("b", "c")
        server.queueChanges(
            events =
                listOf("a", "b").map {
                    server.stateChanged(it, read = false, starred = false)
                }
        )
        engine.sync(downloadContent = false)

        assertEquals(listOf("b", "c"), unread(ListScope.Subscription("col-1")))
        assertEquals(listOf("a", "b"), unread(ListScope.Subscription("sub-1")))
        assertEquals(3, reader.navigation().first().tags.single().unread)
    }

    @Test
    fun unsubscribingKeepsEntriesInACollection() = runTest {
        serveCollection()
        engine.sync()

        // b joins the collection in the same page as its feed's unsubscribe.
        server.collections.getValue("col-1") += "b"
        server.queueChanges(
            events =
                listOf(
                    server.stateChanged("b", read = false, starred = false),
                    SyncEvent.SubscriptionDeleted("sub-1"),
                )
        )
        engine.sync(downloadContent = false)

        assertEquals(listOf("a", "b", "c"), timeline())
        // Their feed is gone, and the collection is tagged.
        assertEquals(emptyList(), timeline(ListScope.Uncategorized))
    }

    @Test
    fun aLongerWindowListsTheOlderEntriesItAdds() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        serve(entry("recent", ageDays = 10), entry("older", ageDays = 60))
        engine.sync(downloadContent = false)
        assertEquals(listOf("recent"), timeline())

        policy = RetentionPolicy(windowDays = 90)
        engine.sync(downloadContent = false)

        assertEquals(listOf("recent", "older"), timeline())
    }

    @Test
    fun aLongerWindowFetchesWhatWasReadWithinIt() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        serve(
            entry("read", ageDays = 400, read = true).copy(readChangedAt = minutesAgo(60 * 24 * 60))
        )
        // Read since, more than a page of them: Recently Read reaches "read" only by paging back.
        repeat(ServerLimits.ENTRIES_PAGE_SIZE + 1) {
            serve(entry("r%03d".format(it), read = true).copy(readChangedAt = minutesAgo(it + 1)))
        }
        engine.sync(downloadContent = false)
        assertFalse("read" in timeline(ListScope.RecentlyRead))

        policy = RetentionPolicy(windowDays = 90)
        engine.sync(downloadContent = false)

        assertTrue("read" in timeline(ListScope.RecentlyRead))
    }

    @Test
    fun aWindowThatShrinksAndGrowsAgainListsWhatItDroppedMeanwhile() = runTest {
        policy = RetentionPolicy(windowDays = 90)
        server.subscriptions += subscription("sub-1")
        serve(entry("recent", ageDays = 10), entry("older", ageDays = 60))
        engine.sync(downloadContent = false)
        policy = RetentionPolicy(windowDays = 30)
        engine.sync(downloadContent = false)
        assertEquals(listOf("recent"), timeline())

        policy = RetentionPolicy(windowDays = 90)
        engine.sync(downloadContent = false)

        assertEquals(listOf("recent", "older"), timeline())
    }

    @Test
    fun aLongerWindowListedPartlyThenShortenedListsFromTheTopWhenItGrowsAgain() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        repeat(250) { serve(entry("e%03d".format(it), ageDays = 1L + it)) }
        engine.sync(downloadContent = false)
        policy = RetentionPolicy(windowDays = 365)
        // The longer window's second page.
        server.entryPageFailures +=
            server.requests.count { it.url.encodedPath.endsWith("/entries") } + 2
        assertFailsWith<Exception> { engine.sync(downloadContent = false) }
        // Back to the window it had: retention drops what the first page brought.
        policy = RetentionPolicy(windowDays = 30)
        engine.sync(downloadContent = false)

        policy = RetentionPolicy(windowDays = 365)
        engine.sync(downloadContent = false)

        assertEquals(250, timeline().size)
    }

    @Test
    fun aWindowShortenedDuringASyncIsListedAgainWhenItGrows() = runTest {
        policy = RetentionPolicy(windowDays = 90)
        server.subscriptions += subscription("sub-1")
        serve(entry("recent", ageDays = 10), entry("older", ageDays = 60))
        engine.sync(downloadContent = false)
        // After this sync's listing, before its retention.
        server.duringRecentlyRead = {
            policy = RetentionPolicy(windowDays = 30)
            server.duringRecentlyRead = null
        }
        engine.sync(downloadContent = false)
        assertEquals(listOf("recent"), timeline())

        policy = RetentionPolicy(windowDays = 90)
        engine.sync(downloadContent = false)

        assertEquals(listOf("recent", "older"), timeline())
    }

    @Test
    fun aDatabaseFromBeforeFullListsListsEveryStarredAndSavedArticle() = runTest {
        server.subscriptions += subscription("sub-1")
        engine.sync(downloadContent = false)
        // What an older app's capped first download left out.
        serve(
            entry("starred", ageDays = 400, read = true, starred = true),
            saved("saved", ageDays = 400),
        )
        db.appMetadataQueries.delete("starred_and_saved_listed")

        engine.sync(downloadContent = false)

        assertEquals(listOf("starred"), timeline(ListScope.Starred))
        assertEquals(listOf("saved"), timeline(ListScope.Saved))
    }

    @Test
    fun anInterruptedListingOfALongerWindowGoesOnWhereItStopped() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        repeat(250) { serve(entry("e%03d".format(it), ageDays = 1L + it)) }
        engine.sync(downloadContent = false)
        policy = RetentionPolicy(windowDays = 365)
        // The longer window's second page.
        server.entryPageFailures +=
            server.requests.count { it.url.encodedPath.endsWith("/entries") } + 2

        assertFailsWith<Exception> { engine.sync(downloadContent = false) }
        val firstPage =
            requests("/entries").last {
                it.url.parameters.names().none { it == "cursor" || it == "sortBy" }
            }
        engine.sync(downloadContent = false)

        assertEquals(250, timeline().size)
        // Not listed from the top again.
        assertEquals(
            firstPage,
            requests("/entries").last {
                it.url.parameters.names().none { it == "cursor" || it == "sortBy" }
            },
        )
    }

    @Test
    fun theFirstSyncListsTheWholeWindowAndEveryStarredArticle() = runTest {
        server.subscriptions += subscription("sub-1")
        // Many pages of each: the window's, and starred ones older than it.
        val pages = ServerLimits.ENTRIES_PAGE_SIZE * 11
        val recent = (0..pages).map { "r%04d".format(it) }
        recent.forEach { serve(entry(it, ageDays = 1)) }
        val starred = (0..pages).map { "s%04d".format(it) }
        starred.forEach { serve(entry(it, ageDays = 400, read = true, starred = true)) }

        engine.sync(downloadContent = false)

        val all = timeline(limit = recent.size + starred.size + 1L)
        assertEquals((recent + starred).toSet(), all.toSet())
    }

    @Test
    fun aDatabaseFromBeforeWindowListingsListsItsWindow() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        val day = 60 * 24
        // Where Recently Read stopped last time.
        serve(entry("seen", read = true).copy(readChangedAt = minutesAgo(10 * day)))
        engine.sync(downloadContent = false)
        // What an older app's database lacks.
        db.appMetadataQueries.delete("window_listed_days")
        serve(
            entry("unlisted", ageDays = 20),
            entry("read", ageDays = 400, read = true).copy(readChangedAt = minutesAgo(20 * day)),
        )
        // More than a page each, between: read since "read", and published before the window
        // but after "read", so neither Recently Read's last stop nor the listing reaches it.
        repeat(ServerLimits.ENTRIES_PAGE_SIZE + 1) {
            serve(
                entry("m%03d".format(it), read = true)
                    .copy(readChangedAt = minutesAgo(11 * day + it))
            )
            serve(entry("o%03d".format(it), ageDays = 100))
        }

        engine.sync(downloadContent = false)

        assertTrue("unlisted" in timeline())
        assertTrue("read" in timeline(ListScope.RecentlyRead, limit = 1000))
    }

    @Test
    fun aListingWhoseCursorTheServerRefusesStartsOver() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        repeat(250) { serve(entry("e%03d".format(it), ageDays = 1L + it)) }
        engine.sync(downloadContent = false)
        policy = RetentionPolicy(windowDays = 365)
        // An unfinished listing's cursor, in a form the server no longer reads.
        db.appMetadataQueries.upsert("window_list_cursor", "stale")
        server.refusedCursors += "stale"

        engine.sync(downloadContent = false)

        assertEquals(250, timeline().size)
    }

    @Test
    fun aChangeSentWhileAListPageIsInFlightOutlastsThePage() = runTest {
        policy = RetentionPolicy(windowDays = 30)
        server.subscriptions += subscription("sub-1")
        serve(entry("a").copy(starredChangedAt = minutesAgo(60)))
        engine.sync(downloadContent = false)
        // A listing's page, read from the server before the user stars "a" and saved after the
        // star was sent: unstarred, as of before. (A star, as nothing else in the sync lists it
        // again; a read would come back through Recently Read.)
        lateinit var send: Job
        server.afterEntryPage = {
            server.afterEntryPage = null
            reader.setStarred("a", true)
            send = launch { engine.flushOutbox() }
            // Sent and committed; the send's pull waits for this sync.
            withContext(Dispatchers.Default) {
                withTimeout(5_000) {
                    while (db.outboxQueries.countStates().executeAsOne() > 0) delay(10)
                }
            }
        }
        policy = RetentionPolicy(windowDays = 365)

        engine.sync(downloadContent = false)
        send.join()

        assertEquals(1, server.starRequests.size)
        assertTrue(reader.entry("a").first()!!.starred)
    }

    @Test
    fun noLimitKeepsAnyArticle() = runTest {
        policy = RetentionPolicy(windowDays = NO_LIMIT)
        server.subscriptions += subscription("sub-1")
        serve(entry("old", ageDays = 4000))

        engine.sync()

        assertEquals(listOf("old"), timeline())
    }

    @Test
    fun aCollectionKeepsNoArticlePastTheWindow() = runTest {
        serveCollection(cAgeDays = 400)

        engine.sync()

        assertEquals(listOf("a"), timeline(ListScope.Subscription("col-1")))
    }

    @Test
    fun theBudgetRanksCollectionArticlesBodiesLikeAnyOthers() = runTest {
        serveCollection()
        engine.sync()
        reader.setRead(listOf("a", "b", "c"), true)

        policy = RetentionPolicy(contentBudgetBytes = bodySize("a"))
        engine.sync()

        assertEquals(listOf("a"), withBodies(listOf("a", "b", "c")))
    }

    @Test
    fun deletingACollectionForgetsItsArticles() = runTest {
        serveCollection()
        engine.sync()

        // The server reports what the collection alone kept visible.
        server.queueChanges(
            events = listOf(SyncEvent.SubscriptionDeleted("col-1")),
            deletions = listOf("c"),
        )
        engine.sync(downloadContent = false)

        assertEquals(listOf("a", "b"), timeline())
        assertEquals(emptyList(), timeline(ListScope.Subscription("col-1")))
    }

    @Test
    fun aDatabaseThatPredatesCollectionsListsThemOnce() = runTest {
        serveCollection()
        engine.sync()
        db.appMetadataQueries.delete("collections_listed")
        server.collections["col-1"] = mutableSetOf("b")
        server.requests.clear()

        engine.sync(downloadContent = false)
        engine.sync(downloadContent = false)

        assertEquals(listOf("b"), timeline(ListScope.Subscription("col-1")))
        assertEquals(
            1,
            server.requests.count { it.url.parameters["subscriptionId"] == "col-1" },
        )
    }

    @Test
    fun resyncKeepsUnsentChanges() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setStarred("a", true)
        server.stateWriteFailure = HttpStatusCode.ServiceUnavailable
        server.queueChanges(resyncRequired = true)

        assertFailsWith<Exception> { engine.sync() }
        server.stateWriteFailure = null
        engine.sync()

        assertEquals(listOf("a"), timeline(ListScope.Starred))
        assertTrue(server.entries.getValue("a").starred)
    }

    @Test
    fun retentionDropsOldEntriesButKeepsStarredAndSaved() = runTest {
        policy = RetentionPolicy(windowDays = 3)
        server.subscriptions += subscription("sub-1")
        serve(
            entry("recent", ageDays = 1),
            entry("old", ageDays = 5),
            entry("old-starred", ageDays = 5, starred = true),
            saved("old-saved", ageDays = 5),
        )

        engine.sync()

        assertEquals(setOf("recent", "old-starred", "old-saved"), timeline().toSet())
    }

    @Test
    fun markAllReadMarksTheEntriesOnTheDeviceAndSendsThem() = runTest {
        server.subscriptions += subscription("sub-1")
        server.subscriptions += subscription("sub-2")
        serve(
            entry("a", ageDays = 1),
            entry("b", ageDays = 2),
            entry("c", subscriptionId = "sub-2"),
        )
        engine.sync()

        assertEquals(2, reader.navigation().first().subscriptions.first { it.id == "sub-1" }.unread)
        val ids = reader.unreadIds(ListScope.Subscription("sub-1"))
        assertEquals(setOf("a", "b"), ids.toSet())
        reader.setRead(ids, true)

        assertEquals(listOf("c"), timeline(unreadOnly = true))
        engine.flushOutbox()
        assertEquals(
            setOf("a", "b"),
            server.markReadRequests.single().entries.map { it.id }.toSet(),
        )
    }

    @Test
    fun uncategorizedHoldsFeedsWithoutATag() = runTest {
        server.subscriptions += subscription("sub-1", tags = listOf(TagRef("tag-1", "News")))
        server.subscriptions += subscription("sub-2")
        serve(
            entry("tagged"),
            entry("untagged", subscriptionId = "sub-2"),
            saved("saved"),
        )
        engine.sync()

        assertEquals(listOf("untagged"), timeline(ListScope.Uncategorized))
        assertEquals(listOf("untagged"), reader.unreadIds(ListScope.Uncategorized))
    }

    @Test
    fun timelineCountIsTheWholeListPastTheLimit() = runTest {
        server.subscriptions += subscription("sub-1", tags = listOf(TagRef("tag-1", "News")))
        server.subscriptions += subscription("sub-2")
        serve(
            entry("a", ageDays = 1),
            entry("b", ageDays = 1, read = true, starred = true),
            entry("c", ageDays = 2, subscriptionId = "sub-2"),
            entry("d", ageDays = 3, read = true, subscriptionId = "sub-2")
                .copy(readChangedAt = minutesAgo(10)),
            saved("e", ageDays = 4).copy(readChangedAt = minutesAgo(20)),
        )
        engine.sync()

        val scopes =
            listOf(
                ListScope.All,
                ListScope.Starred,
                ListScope.Saved,
                ListScope.Subscription("sub-2"),
                ListScope.Tag("tag-1"),
                ListScope.Uncategorized,
                ListScope.RecentlyRead,
            )
        for (scope in scopes) {
            for (unreadOnly in listOf(false, true)) {
                for (keepIds in listOf(emptySet(), setOf("b", "d"))) {
                    val all =
                        reader.timeline(scope, unreadOnly, ListSort.NEWEST, keepIds, 1000).first()
                    assertEquals(
                        all.size.toLong(),
                        reader.timelineCount(scope, unreadOnly, keepIds).first(),
                        "$scope, unreadOnly=$unreadOnly, keepIds=$keepIds",
                    )
                }
            }
        }
        assertEquals(5, reader.timelineCount(ListScope.All, false, emptySet()).first())
    }

    @Test
    fun oldestFirstIsEachListReversedAndPagesFromTheOldest() = runTest {
        server.subscriptions += subscription("sub-1", tags = listOf(TagRef("tag-1", "News")))
        server.subscriptions += subscription("sub-2")
        serve(
            entry("a", ageDays = 1),
            // Same time as "a": the id breaks the tie, the other way round too.
            entry("b", ageDays = 1, read = true, starred = true),
            entry("c", ageDays = 2, subscriptionId = "sub-2"),
            entry("d", ageDays = 3, read = true, subscriptionId = "sub-2")
                .copy(readChangedAt = minutesAgo(10)),
            saved("e", ageDays = 4).copy(readChangedAt = minutesAgo(20)),
        )
        engine.sync()

        val scopes =
            listOf(
                ListScope.All,
                ListScope.Starred,
                ListScope.Saved,
                ListScope.Subscription("sub-2"),
                ListScope.Tag("tag-1"),
                ListScope.Uncategorized,
                ListScope.RecentlyRead,
            )
        for (scope in scopes) {
            for (unreadOnly in listOf(false, true)) {
                val newest = timeline(scope, unreadOnly)
                assertEquals(
                    newest.reversed(),
                    timeline(scope, unreadOnly, oldestFirst = true),
                    "$scope, unreadOnly=$unreadOnly",
                )
            }
        }
        assertEquals(listOf("e", "d"), timeline(oldestFirst = true, limit = 2))
        assertEquals(listOf("e"), timeline(ListScope.RecentlyRead, oldestFirst = true, limit = 1))
    }

    @Test
    fun openingAnEntryDoesNotWaitForTheBackgroundDownload() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"), entry("b"))
        engine.sync(downloadContent = false)

        // The background download stalls on a slow batch.
        val stalled = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        server.duringBatch = { ids ->
            if (ids.size > 1) {
                stalled.complete(Unit)
                release.await()
            }
        }
        val background = launch { engine.sync() }
        stalled.await()

        // Real time: the fake server answers on its own threads.
        withContext(Dispatchers.Default) { withTimeout(5_000) { engine.ensureContent("b") } }
        assertEquals("<p>Body b</p>", reader.entry("b").first()?.content)

        release.complete(Unit)
        background.join()
    }

    /** Entry "a" of sub-1, which has a URL and an article there, on the device. */
    private suspend fun syncArticle(fullContent: Boolean = false) {
        server.subscriptions += subscription("sub-1").copy(fetchFullContent = fullContent)
        serve(entry("a").copy(url = "https://example.com/a"))
        server.articles["a"] = "<p>Full a</p>"
        engine.sync()
    }

    @Test
    fun turningFullContentOnFetchesTheArticleAndShowsIt() = runTest {
        syncArticle()
        assertEquals(
            FullContent("sub-1", enabled = false, needsFetch = true, error = null),
            reader.entry("a").first()?.fullContent,
        )

        engine.setFullContent("a", "sub-1", true)

        val shown = reader.entry("a").first()
        assertEquals("<p>Full a</p>", shown?.content)
        assertTrue(shown?.showsFullContent == true)
        assertEquals(
            FullContent("sub-1", enabled = true, needsFetch = false, error = null),
            shown?.fullContent,
        )
        assertEquals(listOf("a"), server.articleFetches)
    }

    /** The setting, then the article, which comes with the answer: nothing to download after. */
    @Test
    fun turningFullContentOnTakesTwoRequests() = runTest {
        syncArticle()
        val before = server.requests.size

        engine.setFullContent("a", "sub-1", true)

        assertEquals(
            listOf("/api/v1/subscriptions/sub-1", "/api/v1/entries/a/fetch-full-content"),
            server.requests.drop(before).map { it.url.encodedPath },
        )
    }

    @Test
    fun turningFullContentOffShowsTheFeedsBodyAndFetchesNothing() = runTest {
        syncArticle()
        engine.setFullContent("a", "sub-1", true)

        engine.setFullContent("a", "sub-1", false)

        assertEquals("<p>Body a</p>", reader.entry("a").first()?.content)
        assertEquals(listOf("a"), server.articleFetches)
    }

    /** The server counts a fetch again against the user's quota. */
    @Test
    fun anArticleAlreadyFetchedIsntFetchedAgain() = runTest {
        syncArticle()
        engine.setFullContent("a", "sub-1", true)
        engine.setFullContent("a", "sub-1", false)

        engine.setFullContent("a", "sub-1", true)

        assertEquals("<p>Full a</p>", reader.entry("a").first()?.content)
        assertEquals(listOf("a"), server.articleFetches)
    }

    /** The server fetches new entries' articles in the background, after their bodies download. */
    @Test
    fun anArticleTheServerFetchedSinceTheDownloadIsntFetchedAgain() = runTest {
        syncArticle(fullContent = true)
        server.fetchedArticles += "a"

        engine.ensureFullContent("a")

        assertEquals("<p>Full a</p>", reader.entry("a").first()?.content)
        assertEquals(emptyList(), server.articleFetches)
    }

    @Test
    fun aFailedFetchSaysWhyAndIsTriedAgainOnTheNextOpening() = runTest {
        syncArticle(fullContent = true)
        server.articles.clear()

        val failure = assertFailsWith<FullContentFetchFailed> { engine.ensureFullContent("a") }

        assertEquals("HTTP 404", failure.message)
        val shown = reader.entry("a").first()
        assertEquals("<p>Body a</p>", shown?.content)
        assertEquals(
            FullContent("sub-1", enabled = true, needsFetch = true, error = "HTTP 404"),
            shown?.fullContent,
        )
    }

    /** The fetch's answer predates the change, so it mustn't stand as the current body. */
    @Test
    fun fullContentTurnedOffElsewhereDuringAFetchWins() = runTest {
        syncArticle(fullContent = true)
        server.duringArticleFetch = {
            server.subscriptions[0] = server.subscriptions[0].copy(fetchFullContent = false)
            server.queueChanges(
                events = listOf(SyncEvent.SubscriptionUpdated("sub-1", server.subscriptions[0]))
            )
            engine.sync(downloadContent = false)
        }

        engine.ensureFullContent("a")

        assertEquals("<p>Body a</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun fullContentTurnedOnElsewhereReplacesTheSubscriptionsBodies() = runTest {
        syncArticle()
        server.fetchedArticles += "a"
        server.subscriptions[0] = server.subscriptions[0].copy(fetchFullContent = true)
        server.queueChanges(
            events = listOf(SyncEvent.SubscriptionUpdated("sub-1", server.subscriptions[0]))
        )

        engine.sync()

        assertEquals("<p>Full a</p>", reader.entry("a").first()?.content)
    }

    @Test
    fun summariesAreKeptUntilTheArticleChanges() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"))
        server.summaries["a"] = "<p>Short version</p>"
        engine.sync()

        assertTrue(engine.summariesAvailable())
        engine.summarize("a")
        assertEquals("<p>Short version</p>", reader.entry("a").first()?.summary)
        engine.sync()
        assertEquals("<p>Short version</p>", reader.entry("a").first()?.summary)

        // An edit that leaves the body as it was leaves the summary too.
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "New title")))
        )
        engine.sync()
        assertEquals("<p>Short version</p>", reader.entry("a").first()?.summary)

        server.entries["a"] = entry("a").copy(content = "<p>Revised</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )
        engine.sync()
        assertNull(reader.entry("a").first()?.summary)
    }

    @Test
    fun aSummaryOfTheEditedTextOutlastsTheOldBody() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"))
        engine.sync()
        server.entries["a"] = entry("a").copy(content = "<p>Revised</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )
        engine.sync(downloadContent = false)

        // Asked for while the old body is still on screen.
        server.summaries["a"] = "<p>Of the revision</p>"
        engine.summarize("a")
        engine.sync()

        assertEquals("<p>Revised</p>", reader.entry("a").first()?.content)
        assertEquals("<p>Of the revision</p>", reader.entry("a").first()?.summary)
    }

    @Test
    fun aSummaryRequestedBeforeAnEditIsNotKept() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"))
        server.summaries["a"] = "<p>Of the old text</p>"
        engine.sync()

        server.duringSummary = {
            server.queueChanges(
                events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Edited")))
            )
            engine.sync(downloadContent = false)
        }
        engine.summarize("a")

        assertNull(reader.entry("a").first()?.summary)
    }

    @Test
    fun unsubscribingTakesTheSummariesWithIt() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"))
        server.summaries["a"] = "<p>Summary</p>"
        engine.sync()
        engine.summarize("a")

        server.queueChanges(events = listOf(SyncEvent.SubscriptionDeleted("sub-1")))
        engine.sync(downloadContent = false)

        assertEquals(0L, summaryRows())
    }

    private fun summaryRows(): Long =
        driver
            .executeQuery(
                null,
                "SELECT count(*) FROM entry_summary",
                { cursor ->
                    cursor.next()
                    QueryResult.Value(cursor.getLong(0) ?: 0L)
                },
                0,
            )
            .value

    @Test
    fun aFailedSummaryStoresNothing() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a"))
        engine.sync()

        assertFailsWith<ApiException> { engine.summarize("a") }
        assertNull(reader.entry("a").first()?.summary)
    }

    @Test
    fun theBudgetKeepsARecentlyOpenedBody() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("old", ageDays = 3), entry("new", ageDays = 1))
        engine.sync()
        reader.setRead(listOf("old", "new"), true)
        // Oldest read goes first, unless it was just opened (it may be on screen).
        reader.markOpened("old")

        // Room for one body.
        policy = RetentionPolicy(contentBudgetBytes = bodySize("old"))
        engine.sync()

        assertEquals("<p>Body old</p>", reader.entry("old").first()?.content)
        assertNull(reader.entry("new").first()?.content)
    }

    private fun requests(path: String) =
        server.requests.filter { it.url.encodedPath.endsWith(path) }

    /** What [id]'s body takes of the content budget: its HTML and its text in the search index. */
    private fun bodySize(id: String) = ("<p>Body $id</p>" + "Body $id").length.toLong()

    /** [entries] arriving as the server reports new ones: without their bodies. */
    private fun arrive(vararg entries: FullEntry) {
        serve(*entries)
        server.queueChanges(
            events =
                entries.map {
                    server.newEntry(
                        it.id,
                        it.subscriptionId,
                        EventEntry(
                            type = it.type,
                            title = it.title,
                            publishedAt = it.publishedAt,
                            fetchedAt = it.fetchedAt,
                        ),
                    )
                }
        )
    }

    private suspend fun withBodies(ids: List<String>) = ids.filter {
        reader.entry(it).first()?.content != null
    }

    @Test
    fun pastTheBudgetNewArticlesBodiesTakeTheOldestsPlace() = runTest {
        server.subscriptions += subscription("sub-1")
        // More than one download's batch of each.
        val old = (0..CONTENT_BATCH).map { "o%03d".format(it) }
        val new = (0..CONTENT_BATCH).map { "n%03d".format(it) }
        serve(*old.map { entry(it, ageDays = 3) }.toTypedArray())
        engine.sync()
        policy = RetentionPolicy(contentBudgetBytes = old.sumOf(::bodySize))

        arrive(*new.map { entry(it, ageDays = 1) }.toTypedArray())
        engine.sync()

        assertEquals(new, withBodies(old + new))
    }

    @Test
    fun theBodyReachingTheBudgetStaysAndAnEvictedOneIsntDownloadedAgain() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a", ageDays = 1), entry("b", ageDays = 2), entry("c", ageDays = 3))
        engine.sync()
        // a fits, b reaches the budget, and c is past it.
        policy = RetentionPolicy(contentBudgetBytes = bodySize("a") + bodySize("b") / 2)

        engine.sync()
        assertEquals(listOf("a", "b"), withBodies(listOf("a", "b", "c")))
        val downloads = requests("/entries/batch").size
        engine.sync()

        assertEquals(downloads, requests("/entries/batch").size)
        assertEquals(listOf("a", "b"), withBodies(listOf("a", "b", "c")))
    }

    @Test
    fun anEditThatGrowsABodyPastTheBudgetEvictsLessImportantOnes() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a", ageDays = 1), entry("b", ageDays = 2))
        engine.sync()
        policy = RetentionPolicy(contentBudgetBytes = bodySize("a") + bodySize("b"))
        server.entries["a"] = entry("a").copy(content = "<p>${"Longer ".repeat(10)}</p>")
        server.queueChanges(
            events = listOf(SyncEvent.EntryUpdated("a", EntryMetadata(title = "Revised")))
        )

        engine.sync()

        assertEquals(listOf("a"), withBodies(listOf("a", "b")))
    }

    @Test
    fun starredArticlesBodiesAreDownloadedPastTheBudget() = runTest {
        policy = RetentionPolicy(contentBudgetBytes = bodySize("a"))
        server.subscriptions += subscription("sub-1")
        serve(entry("a", starred = true), entry("b", ageDays = 2, starred = true))

        engine.sync()

        assertEquals(listOf("a", "b"), withBodies(listOf("a", "b")))
    }

    @Test
    fun theBudgetEvictsReadBodiesBeforeOlderUnreadOnes() = runTest {
        server.subscriptions += subscription("sub-1")
        serve(entry("a", ageDays = 1), entry("b", ageDays = 2))
        engine.sync()
        reader.setRead(listOf("a"), true)

        policy = RetentionPolicy(contentBudgetBytes = bodySize("b"))
        engine.sync()

        assertEquals(listOf("b"), withBodies(listOf("a", "b")))
    }

    @Test
    fun aPageMentioningMoreEntriesThanOneBatchFetchTakesSeveral() = runTest {
        engine.sync()
        // More than /entries/batch takes at once (the fake, like the server, rejects that).
        val ids = (0 until 150).map { "m%03d".format(it) }
        ids.forEach { server.entries[it] = entry(it, read = true, starred = true) }
        server.queueChanges(
            events = ids.map { server.stateChanged(it, read = true, starred = true) }
        )

        engine.sync(downloadContent = false)

        assertEquals(ids.toSet(), timeline(ListScope.Starred).toSet())
        assertEquals(2, requests("/entries/batch").size)
    }

    @Test
    fun everyPageOfACatchUpIsSentWhereItStartedEvenAfterAnInterruption() = runTest {
        serve(entry("a"))
        engine.sync()
        val start = server.cursors.entries
        server.queueChanges(
            events = listOf(server.stateChanged("a", read = true, starred = false)),
            hasMore = true,
            entriesCursor = "2026-02-01T00:00:00Z",
        )
        // The second page fails once, on fetching the entry it brings.
        serve(entry("b", read = true, starred = true))
        server.queueChanges(
            events =
                listOf(
                    server.stateChanged("a", read = false, starred = true),
                    server.stateChanged("b", read = true, starred = true),
                ),
            entriesCursor = "2026-03-01T00:00:00Z",
            times = 2,
        )
        server.batchFailure = HttpStatusCode.ServiceUnavailable
        val batchesBefore = requests("/entries/batch").size

        assertFailsWith<ApiException> { engine.sync(downloadContent = false) }
        engine.sync(downloadContent = false)
        engine.sync(downloadContent = false)

        assertEquals(
            listOf(
                start to start,
                start to start,
                "2026-02-01T00:00:00Z" to start,
                "2026-02-01T00:00:00Z" to start,
                // Caught up: the next pull starts a catch-up of its own.
                "2026-03-01T00:00:00Z" to "2026-03-01T00:00:00Z",
            ),
            requests("/sync/changes")
                .filter { it.url.parameters["entries"] != null }
                .map { it.url.parameters["entries"] to it.url.parameters["entriesSince"] },
        )
        // Only the entry the device lacked was fetched (twice: the first try failed).
        assertEquals(2, requests("/entries/batch").size - batchesBefore)
        assertEquals(setOf("a", "b"), timeline(ListScope.Starred).toSet())
    }

    @Test
    fun spamIsLeftOutAsTheServersListsLeaveItOut() = runTest {
        engine.sync()
        serve(entry("spam"), entry("spam-changed"))
        // Without their data: that's how the server marks spam.
        server.queueChanges(
            events =
                listOf(
                    server.newEntry("spam", "sub-1", entry = null),
                    server.stateChanged("spam-changed", read = false, starred = false),
                )
        )

        engine.sync(downloadContent = false)

        assertEquals(emptyList(), timeline())
        assertTrue(requests("/entries/batch").isEmpty())
    }

    @Test
    fun anEntryOfATypeNewerThanTheAppIsKeptAsNotSaved() = runTest {
        serve(
            entry("new-type", type = "podcast"),
            saved("saved"),
        )

        engine.sync()

        assertEquals(setOf("new-type", "saved"), timeline().toSet())
        assertEquals(listOf("saved"), timeline(ListScope.Saved))
        assertEquals(1, reader.navigation().first().savedUnread)
    }

    /** The server's feed title for every saved article is "Saved Articles". */
    @Test
    fun aSavedArticlesSourceIsItsSiteAndAFeedEntrysIsItsFeed() = runTest {
        serve(
            saved("saved").copy(feedTitle = "Saved Articles", siteName = "Example"),
            saved("no-site").copy(feedTitle = "Saved Articles"),
            entry("web").copy(feedTitle = "Rust Weekly", siteName = "rust.example"),
        )

        engine.sync()

        val sources = reader.timeline(ListScope.All, false, ListSort.NEWEST, emptySet(), 10).first()
        assertEquals(
            mapOf("saved" to "Example", "no-site" to "Saved Articles", "web" to "Rust Weekly"),
            sources.associate { it.id to it.source },
        )
        assertEquals("Example", reader.entry("saved").first()?.source)
    }

    @Test
    fun savedIsTheSavedSubscriptionsArticlesWhateverTheirType() = runTest {
        serve(
            entry("member").copy(subscriptionIds = listOf(SAVED_SUBSCRIPTION)),
            entry("typed", type = "saved"),
        )

        engine.sync()

        assertEquals(listOf("member"), timeline(ListScope.Saved))
        assertEquals(listOf("member"), reader.unreadIds(ListScope.Saved))
        assertEquals(1, reader.navigation().first().savedUnread)
    }

    @Test
    fun retentionKeepsTheSavedSubscriptionsArticlesNotSavedTypes() = runTest {
        policy = RetentionPolicy(windowDays = 3)
        server.subscriptions += subscription("sub-1")
        serve(
            entry("member", ageDays = 5, read = true)
                .copy(subscriptionIds = listOf(SAVED_SUBSCRIPTION)),
            entry("typed", ageDays = 5, read = true, type = "saved"),
            entry("typed-recent", ageDays = 1, read = true, type = "saved"),
        )

        engine.sync()

        assertEquals(setOf("member", "typed-recent"), timeline().toSet())
        // Read, and saved: kept in the lists, but its body is downloaded only when opened.
        assertNull(reader.entry("member").first()?.content)
    }

    @Test
    fun articlesSavedAfterTheDeviceListedSubscriptionsGoIntoSaved() = runTest {
        // Retention keeps no read article that isn't exempt.
        policy = RetentionPolicy(maxReadEntries = 0)
        server.savedSubscriptionId = null
        engine.sync()
        // The first save creates the Saved subscription. Read elsewhere, s arrives through
        // Recently Read before any change names Saved.
        server.savedSubscriptionId = SAVED_SUBSCRIPTION
        serve(saved("s", read = true).copy(readChangedAt = minutesAgo(1)), saved("t"))
        engine.sync(downloadContent = false)
        // Kept, though the device doesn't know yet that its subscription is Saved.
        assertEquals(listOf("s"), timeline(ListScope.RecentlyRead))

        server.queueChanges(
            events =
                listOf(
                    server.newEntry(
                        "t",
                        SAVED_SUBSCRIPTION,
                        EventEntry(type = "saved", title = "t", fetchedAt = "2026-09-28T12:00:00Z"),
                    )
                )
        )
        // A pull alone, which doesn't list Recently Read again.
        engine.flushOutbox()

        assertEquals(listOf("t", "s"), timeline(ListScope.Saved))
        assertEquals(1, reader.navigation().first().savedUnread)
    }

    @Test
    fun aSubscriptionNoListingExplainsIsListedForOnce() = runTest {
        server.savedSubscriptionId = null
        engine.sync()
        serve(entry("a", subscriptionId = "unlisted"))
        server.queueChanges(
            events = listOf(server.stateChanged("a", read = false, starred = false)),
            times = 3,
        )

        repeat(3) { engine.sync(downloadContent = false) }

        // The bootstrap's, and one more for the unknown subscription.
        assertEquals(2, requests("/subscriptions").size)
    }

    @Test
    fun aServerThatListsSavedDoesNotMakeItAFeed() = runTest {
        server.savedSubscriptionId = null
        server.subscriptions += subscription("sub-1", title = "Feed")
        server.subscriptions +=
            Subscription(SAVED_SUBSCRIPTION, type = "saved", title = "Saved", tags = emptyList())
        serve(entry("a"), saved("s"))

        engine.sync()

        assertEquals(listOf("Feed"), reader.navigation().first().subscriptions.map { it.title })
        assertEquals(listOf("s"), timeline(ListScope.Saved))
    }

    @Test
    fun aFailedSendStillPullsAndThenFails() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)
        server.stateWriteFailure = HttpStatusCode.ServiceUnavailable
        fun newEntry(id: String) =
            server.newEntry(
                id,
                "sub-1",
                EventEntry(type = "web", title = id, fetchedAt = "2026-09-29T11:00:00Z"),
            )

        server.queueChanges(events = listOf(newEntry("b")))
        assertFailsWith<ApiException> { engine.flushOutbox() }
        server.queueChanges(events = listOf(newEntry("c")))
        assertFailsWith<ApiException> { engine.sync() }

        assertEquals(setOf("a", "b", "c"), timeline().toSet())
        assertEquals(1, db.outboxQueries.countStates().executeAsOne())
    }

    @Test
    fun aKnownEventThatDoesNotParseFailsThePageInsteadOfBeingSkipped() = runTest {
        engine.sync()
        server.changes.addLast(
            com.lionreader.shared.api.SyncChanges(
                events =
                    listOf(
                        kotlinx.serialization.json.buildJsonObject {
                            put("type", kotlinx.serialization.json.JsonPrimitive("entry_updated"))
                            put("entryId", kotlinx.serialization.json.JsonPrimitive("a"))
                        }
                    ),
                hasMore = false,
                cursors = server.cursors.copy(entries = "2026-02-01T00:00:00Z"),
                deletions = emptyList(),
                resyncRequired = false,
            )
        )

        assertFailsWith<kotlinx.serialization.SerializationException> {
            engine.sync(downloadContent = false)
        }
        engine.sync(downloadContent = false)

        // The cursor didn't move past it.
        assertEquals(
            server.cursors.entries,
            requests("/sync/changes").last().url.parameters["entries"],
        )
    }

    @Test
    fun subscriptionEventsStoreTheirRow() = runTest {
        serve()
        engine.sync()
        val tech = TagRef("tag-1", "Tech")
        server.queueChanges(
            events =
                listOf(
                    SyncEvent.SubscriptionCreated(
                        "sub-2",
                        row =
                            Subscription(
                                "sub-2",
                                type = "web",
                                title = "Mine",
                                originalTitle = "Theirs",
                                tags = emptyList(),
                            ),
                    )
                )
        )
        engine.sync(downloadContent = false)
        suspend fun sub2() = reader.navigation().first().subscriptions.single { it.id == "sub-2" }
        assertEquals("Mine", sub2().title)

        server.queueChanges(
            events =
                listOf(
                    SyncEvent.SubscriptionUpdated(
                        "sub-2",
                        row =
                            Subscription(
                                "sub-2",
                                type = "web",
                                title = "Theirs",
                                originalTitle = "Theirs",
                                tags = listOf(tech),
                            ),
                    )
                )
        )
        engine.sync(downloadContent = false)

        assertEquals("Theirs", sub2().title)
        assertEquals(listOf("tag-1"), sub2().tagIds)
    }

    /** From a server that predates subscription events' `row`. */
    @Test
    fun aSubscriptionEventWithoutItsRowListsSubscriptions() = runTest {
        engine.sync()
        server.subscriptions +=
            Subscription(
                "sub-2",
                type = "email",
                title = "Newsletter",
                originalTitle = "Newsletter",
                tags = emptyList(),
            )
        server.queueChanges(events = listOf(SyncEvent.SubscriptionCreated("sub-2")))

        engine.sync(downloadContent = false)

        fun sub2() =
            db.subscriptionQueries.selectSubscriptions().executeAsList().single { it.id == "sub-2" }
        assertEquals("email", sub2().type)

        server.subscriptions[server.subscriptions.lastIndex] =
            server.subscriptions.last().copy(title = "Renamed")
        server.queueChanges(events = listOf(SyncEvent.SubscriptionUpdated("sub-2")))
        engine.sync(downloadContent = false)

        assertEquals("Renamed", sub2().title)
    }

    @Test
    fun aChangeUndoneAtTheSameMomentAsItsFlushIsKept() = runTest {
        serve(entry("a"))
        engine.sync()
        reader.setRead(listOf("a"), true)
        // Same clock reading, other value.
        server.duringStateWrite = {
            server.duringStateWrite = null
            reader.setRead(listOf("a"), false)
        }

        engine.flushOutbox()

        assertEquals(1, db.outboxQueries.countStates().executeAsOne())
        assertEquals(false, reader.entry("a").first()?.read)
    }

    // ---- Orders by score and position (#2064) ----------------------------

    /** As the server sends an entry with its score, in no collection or ordered in none. */
    private fun scored(id: String, score: Double?, ageDays: Long, read: Boolean = false) =
        entry(id, ageDays, read).copy(score = score, positions = emptyMap())

    @Test
    fun byScoreHighestOrLowestFirstThenTheUnscoredNewestFirst() = runTest {
        serve(
            scored("a", 2.0, ageDays = 1, read = true),
            scored("b", 2.0, ageDays = 3),
            scored("c", 5.0, ageDays = 2),
            scored("d", null, ageDays = 1),
            scored("e", null, ageDays = 4),
            scored("f", -1.0, ageDays = 5),
            // Same score and time as b: the id breaks the tie, flipped with the rest.
            scored("g", 2.0, ageDays = 3),
        )
        engine.sync(downloadContent = false)

        assertEquals(listOf("c", "a", "g", "b", "f", "d", "e"), timeline(sort = ListSort.HIGHEST))
        assertEquals(listOf("f", "b", "g", "a", "c", "d", "e"), timeline(sort = ListSort.LOWEST))
        assertEquals(listOf("c", "a", "g"), timeline(sort = ListSort.HIGHEST, limit = 3))
        assertEquals(
            listOf("c", "g", "b", "f", "d", "e"),
            timeline(unreadOnly = true, sort = ListSort.HIGHEST),
        )
        // Counted as by date.
        assertEquals(6, reader.timelineCount(ListScope.All, true, emptySet()).first())
    }

    @Test
    fun byPositionInEachCollectionFirstOrLastThenTheRestNewestFirst() = runTest {
        server.subscriptions += subscription("sub-1")
        for (id in listOf("col-1", "col-2")) {
            server.subscriptions +=
                Subscription(id, COLLECTION_TYPE, title = id, tags = emptyList())
        }
        fun placed(id: String, ageDays: Long, vararg positions: Pair<String, Double>) =
            entry(id, ageDays).copy(positions = positions.toMap())
        serve(
            placed("p1", 2, "col-1" to 1.0, "col-2" to 1.0),
            placed("p2", 1, "col-1" to 2.0),
            placed("p3", 3, "col-1" to 2.0),
            placed("p4", 1),
            placed("p5", 5),
            // Last in one collection, first in the other.
            placed("x", 4, "col-1" to 3.0, "col-2" to 0.0),
        )
        server.collections["col-1"] = mutableSetOf("p1", "p2", "p3", "p4", "p5", "x")
        server.collections["col-2"] = mutableSetOf("p1", "x")
        engine.sync(downloadContent = false)

        val col1 = ListScope.Subscription("col-1")
        assertEquals(
            listOf("p1", "p3", "p2", "x", "p4", "p5"),
            timeline(col1, sort = ListSort.FIRST),
        )
        assertEquals(
            listOf("x", "p2", "p3", "p1", "p4", "p5"),
            timeline(col1, sort = ListSort.LAST),
        )
        assertEquals(
            listOf("x", "p1"),
            timeline(ListScope.Subscription("col-2"), sort = ListSort.FIRST),
        )
    }

    @Test
    fun stateChangesSetAndClearScoresAndPositions() = runTest {
        server.subscriptions += subscription("sub-1")
        server.subscriptions +=
            Subscription("col-1", COLLECTION_TYPE, title = "Col", tags = emptyList())
        serve(scored("a", null, ageDays = 1), scored("b", null, ageDays = 2))
        server.collections["col-1"] = mutableSetOf("a", "b")
        engine.sync(downloadContent = false)
        val col1 = ListScope.Subscription("col-1")
        assertEquals(listOf("a", "b"), timeline(sort = ListSort.HIGHEST))

        fun changed(score: Double?, positions: Map<String, Double>?) =
            server
                .stateChanged("b", read = false, starred = false)
                .copy(score = score, positions = positions)
        server.queueChanges(events = listOf(changed(4.0, mapOf("col-1" to 1.0))))
        engine.sync(downloadContent = false)
        assertEquals(listOf("b", "a"), timeline(sort = ListSort.HIGHEST))
        assertEquals(listOf("b", "a"), timeline(col1, sort = ListSort.FIRST))

        // A server a release behind says nothing of them: they stay.
        server.queueChanges(events = listOf(changed(null, null)))
        engine.sync(downloadContent = false)
        assertEquals(listOf("b", "a"), timeline(sort = ListSort.HIGHEST))
        assertEquals(listOf("b", "a"), timeline(col1, sort = ListSort.FIRST))

        server.queueChanges(events = listOf(changed(null, emptyMap())))
        engine.sync(downloadContent = false)
        assertEquals(listOf("a", "b"), timeline(sort = ListSort.HIGHEST))
        assertEquals(listOf("a", "b"), timeline(col1, sort = ListSort.FIRST))
    }

    @Test
    fun aListOffersTheOrdersItHasValuesFor() = runTest {
        server.subscriptions += subscription("sub-1")
        server.subscriptions +=
            Subscription("col-1", COLLECTION_TYPE, title = "Col", tags = emptyList())
        serve(
            scored("a", 1.0, ageDays = 1, read = true),
            entry("b", ageDays = 2).copy(positions = mapOf("col-1" to 1.0)),
        )
        server.collections["col-1"] = mutableSetOf("b")
        engine.sync(downloadContent = false)

        suspend fun sortable(scope: ListScope, unreadOnly: Boolean = false) =
            reader.sortable(scope, unreadOnly, emptySet()).first()
        assertEquals(Sortable(score = true, position = false), sortable(ListScope.All))
        assertEquals(
            Sortable(score = true, position = false),
            sortable(ListScope.Subscription("sub-1")),
        )
        assertEquals(
            Sortable(score = false, position = true),
            sortable(ListScope.Subscription("col-1")),
        )
        // With the list's filters: a's read.
        assertEquals(Sortable.DATE_ONLY, sortable(ListScope.All, unreadOnly = true))
        assertEquals(
            Sortable(score = true, position = false),
            reader.sortable(ListScope.All, true, setOf("a")).first(),
        )
        assertEquals(Sortable.DATE_ONLY, sortable(ListScope.RecentlyRead))
    }

    @Test
    fun aDatabaseOlderThanScoresListsTheScoredEntriesOnce() = runTest {
        serve(scored("a", null, ageDays = 1), scored("b", 1.0, ageDays = 2))
        engine.sync(downloadContent = false)
        // As 10.sqm leaves a database: no scores, none listed.
        driver.execute(null, "UPDATE entry SET score = NULL", 0)
        db.appMetadataQueries.delete("scores_listed")
        // Scored on the server, never on the device: listing scores doesn't add it.
        serve(scored("z", 9.0, ageDays = 1))

        engine.sync(downloadContent = false)
        engine.sync(downloadContent = false)

        assertEquals(listOf("b", "a"), timeline(sort = ListSort.HIGHEST))
        assertEquals(
            1,
            server.requests.count { it.url.parameters["sortBy"] == "score" },
        )
    }

    /** The server sends a new entry's score and positions in the state change beside it. */
    @Test
    fun aNewEntrysRankingsComeWithItsStateChange() = runTest {
        server.subscriptions += subscription("sub-1")
        server.subscriptions +=
            Subscription("col-1", COLLECTION_TYPE, title = "Col", tags = emptyList())
        serve(entry("a", ageDays = 1).copy(positions = mapOf("col-1" to 2.0)))
        server.collections["col-1"] = mutableSetOf("a", "n")
        engine.sync(downloadContent = false)

        val published = Instant.fromEpochMilliseconds(NOW - 2 * DAY).toString()
        server.queueChanges(
            events =
                listOf(
                    server.newEntry(
                        "n",
                        "sub-1",
                        EventEntry(type = "web", publishedAt = published, fetchedAt = published),
                    ),
                    server
                        .stateChanged("n", read = false, starred = false, subscriptionId = "sub-1")
                        .copy(score = 3.0, positions = mapOf("col-1" to 1.0)),
                )
        )
        engine.sync(downloadContent = false)

        assertEquals(
            listOf("n", "a"),
            timeline(ListScope.Subscription("col-1"), sort = ListSort.FIRST),
        )
        assertEquals(listOf("n", "a"), timeline(sort = ListSort.HIGHEST))
    }
}
