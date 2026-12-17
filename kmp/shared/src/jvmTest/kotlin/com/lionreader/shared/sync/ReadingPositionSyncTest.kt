package com.lionreader.shared.sync

import app.cash.sqldelight.driver.jdbc.sqlite.JdbcSqliteDriver
import com.lionreader.shared.api.FullEntry
import com.lionreader.shared.api.ServerReadingPosition
import com.lionreader.shared.api.SetReadingPositionRequest
import com.lionreader.shared.api.Subscription
import com.lionreader.shared.data.AppSchema
import com.lionreader.shared.data.Reader
import com.lionreader.shared.data.ReadingPosition
import com.lionreader.shared.db.LionReaderDatabase
import io.ktor.http.HttpStatusCode
import kotlin.random.Random
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest

private val NOW = Instant.parse("2026-09-29T12:00:00Z").toEpochMilliseconds()
private const val DAY = 24L * 60 * 60 * 1000

/** Reading positions (#2490): saved on the device, sent with the outbox, merged from the server. */
class ReadingPositionSyncTest {
    private val driver = JdbcSqliteDriver(JdbcSqliteDriver.IN_MEMORY)
    private val db = LionReaderDatabase(driver).also { AppSchema.create(driver) }
    private val server = FakeServer()
    private var clock = NOW
    private var policy = RetentionPolicy()
    private val engine = SyncEngine(server.api(), driver, { clock }, { policy })
    private val reader = Reader(db, { clock }, Dispatchers.Unconfined) {}

    @AfterTest fun close() = driver.close()

    private fun serve(id: String, ageDays: Long = 1) {
        val published = at(NOW - ageDays * DAY)
        server.entries[id] =
            FullEntry(
                id = id,
                subscriptionId = "sub-1",
                subscriptionIds = listOf("sub-1"),
                type = "web",
                title = "Title $id",
                publishedAt = published,
                fetchedAt = published,
                read = false,
                starred = false,
                content = "<p>Body $id</p>",
            )
    }

    private suspend fun readingPosition(id: String) = reader.entry(id).first()?.readingPosition

    private fun unsent() = db.readingPositionQueries.countUnsent().executeAsOne()

    private fun at(millis: Long) = Instant.fromEpochMilliseconds(millis).toString()

    /** The reader got to [position] in [id] now. */
    private suspend fun save(id: String, position: ReadingPosition) =
        reader.saveReadingPosition(id, position, clock)

    @Test
    fun aPositionShowsAtOnceAndIsSentWithWhenTheReaderGotThere() = runTest {
        serve("a")
        engine.sync()

        // Saved after it was reported (ReadingPositionSaver), with the time it was.
        clock = NOW + 8_000
        reader.saveReadingPosition("a", ReadingPosition(3, "Third"), NOW + 5_000)
        assertEquals(ReadingPosition(3, "Third"), readingPosition("a"))
        assertEquals(1, unsent())

        clock = NOW + 60_000
        engine.flushOutbox()

        val (id, sent) = server.readingPositionRequests.single()
        assertEquals("a", id)
        assertEquals(
            SetReadingPositionRequest(3, "Third", at(NOW + 5_000), at(NOW + 60_000)),
            sent,
        )
        assertEquals(0, unsent())
        assertEquals(ReadingPosition(3, "Third"), readingPosition("a"))
    }

    @Test
    fun theServersPositionReplacesASentOneOnlyWhenNewer() = runTest {
        serve("a")
        engine.sync()
        clock = NOW + 5_000
        save("a", ReadingPosition(2, "Mine"))
        engine.flushOutbox()

        server.readingPositions["a"] = ServerReadingPosition(1, "Older", at(NOW))
        engine.refreshReadingPosition("a")
        assertEquals(ReadingPosition(2, "Mine"), readingPosition("a"))

        // Read on another device since.
        server.readingPositions["a"] = ServerReadingPosition(7, "Elsewhere", at(NOW + 10_000))
        engine.refreshReadingPosition("a")
        assertEquals(ReadingPosition(7, "Elsewhere"), readingPosition("a"))
        assertEquals(0, unsent())
    }

    @Test
    fun anUnsentPositionOnASlowClockOutlastsAnOlderOneFromTheServer() = runTest {
        // The device's clock runs ten minutes slow; the server rebases what it sends.
        val model = ModelServer({ clock }, Random(0))
        val entry = model.addEntry()
        val slow = 10 * 60_000L
        val device = JdbcSqliteDriver(JdbcSqliteDriver.IN_MEMORY).also { AppSchema.create(it) }
        val deviceDb = LionReaderDatabase(device)
        val deviceEngine =
            SyncEngine(model.api(StandardTestDispatcher(testScheduler)), device, { clock - slow }) {
                policy
            }
        val deviceReader = Reader(deviceDb, { clock - slow }, Dispatchers.Unconfined) {}
        try {
            deviceEngine.sync()
            // Another device saves a position; five minutes later this one reads further, offline.
            model.remotePosition(entry, 10)
            clock += 5 * 60_000L
            deviceReader.saveReadingPosition(entry.id, ReadingPosition(20, "Twenty"), clock - slow)

            // Opening the entry: the server's position looks newer by the device's clock.
            deviceEngine.refreshReadingPosition(entry.id)
            val mine = ReadingPosition(20, "Twenty")
            assertEquals(mine, deviceReader.entry(entry.id).first()?.readingPosition)

            deviceEngine.flushOutbox()
            assertEquals(20, entry.readingPosition?.element)
            assertEquals(mine, deviceReader.entry(entry.id).first()?.readingPosition)
            assertEquals(0, deviceDb.readingPositionQueries.countUnsent().executeAsOne())
        } finally {
            device.close()
        }
    }

    @Test
    fun aPositionTheServerHasANewerOneThanGivesWayToIt() = runTest {
        serve("a")
        engine.sync()
        // Read offline, then on another device before this one sends.
        save("a", ReadingPosition(2, "Offline"))
        server.readingPositions["a"] = ServerReadingPosition(7, "Elsewhere", at(NOW + 10_000))

        engine.flushOutbox()

        assertEquals(ReadingPosition(7, "Elsewhere"), readingPosition("a"))
        assertEquals(0, unsent())
    }

    @Test
    fun aPositionMovedWhileItsSendIsInFlightIsKept() = runTest {
        serve("a")
        engine.sync()
        save("a", ReadingPosition(2, "Two"))
        server.duringPositionWrite = {
            server.duringPositionWrite = null
            clock += 1_000
            save("a", ReadingPosition(5, "Five"))
        }

        engine.flushOutbox()

        assertEquals(ReadingPosition(5, "Five"), readingPosition("a"))
        assertEquals(1, unsent())
        engine.flushOutbox()
        assertEquals(
            ServerReadingPosition(5, "Five", at(NOW + 1_000)),
            server.readingPositions["a"],
        )
    }

    @Test
    fun aTransientFailureKeepsThePositionAndARejectionDropsIt() = runTest {
        serve("a")
        engine.sync()
        save("a", ReadingPosition(2, "Two"))

        server.positionWriteFailure = HttpStatusCode.ServiceUnavailable
        assertFailsWith<Exception> { engine.flushOutbox() }
        assertEquals(1, unsent())

        server.positionWriteFailure = HttpStatusCode.BadRequest
        engine.flushOutbox()
        assertEquals(0, unsent())
        // Still the reader's place on this device.
        assertEquals(ReadingPosition(2, "Two"), readingPosition("a"))
    }

    @Test
    fun retentionDropsSentPositionsWithTheirEntriesButKeepsUnsentOnes() = runTest {
        serve("a", ageDays = 5)
        serve("b", ageDays = 5)
        server.subscriptions +=
            Subscription("sub-1", type = "web", title = "Feed", tags = emptyList())
        engine.sync()
        save("a", ReadingPosition(1, "Sent"))
        engine.flushOutbox()
        save("b", ReadingPosition(1, "Unsent"))

        policy = RetentionPolicy(windowDays = 3)
        server.positionWriteFailure = HttpStatusCode.ServiceUnavailable
        assertFailsWith<Exception> { engine.sync() }

        assertNull(reader.entry("a").first())
        assertNull(db.readingPositionQueries.selectForEntry("a").executeAsOneOrNull())
        assertNotNull(db.readingPositionQueries.selectForEntry("b").executeAsOneOrNull())
        assertEquals(1, unsent())
    }
}
