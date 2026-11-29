package com.lionreader.shared.data

import app.cash.sqldelight.driver.jdbc.sqlite.JdbcSqliteDriver
import com.lionreader.shared.db.LionReaderDatabase
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** The server's state merging with the device's by change time (LocalStore.applyServerState). */
class ServerStateMergeTest {
    private val driver = JdbcSqliteDriver(JdbcSqliteDriver.IN_MEMORY)
    private val db = LionReaderDatabase(driver).also { AppSchema.create(driver) }
    private val store = LocalStore(db)

    @AfterTest fun close() = driver.close()

    private fun state() =
        db.entryQueries.selectById("a").executeAsOne().let {
            (it.read == 1L) to (it.starred == 1L)
        }

    private fun apply(read: Boolean, starred: Boolean, readAt: String?, starredAt: String?) =
        store.applyServerState("a", read, starred, readAt, starredAt)

    @Test
    fun eachFieldTakesOnlyStateAtLeastAsNewAsItsOwn() {
        db.entryQueries.insertIgnore("a", "web", 0, 0, 0, 0)
        apply(true, true, "2026-11-01T00:00:02Z", "2026-11-01T00:00:02Z")

        // Older for both: kept.
        apply(false, false, "2026-11-01T00:00:01Z", "2026-11-01T00:00:01Z")
        assertEquals(true to true, state())
        // No time at all is older than any.
        apply(false, false, null, null)
        assertEquals(true to true, state())
        // Newer read, older star: each field on its own.
        apply(false, false, "2026-11-01T00:00:03Z", "2026-11-01T00:00:01Z")
        assertEquals(false to true, state())
        // As new: taken.
        apply(false, false, "2026-11-01T00:00:03Z", "2026-11-01T00:00:02Z")
        assertEquals(false to false, state())
    }

    @Test
    fun aServerThatSendsNoStarredTimeIsTakenAtItsWord() {
        db.entryQueries.insertIgnore("a", "web", 0, 0, 0, 0)

        apply(false, true, null, null)
        assertEquals(false to true, state())
        apply(false, false, null, null)
        assertEquals(false to false, state())
    }
}
