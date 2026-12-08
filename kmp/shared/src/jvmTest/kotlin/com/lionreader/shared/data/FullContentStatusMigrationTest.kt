package com.lionreader.shared.data

import app.cash.sqldelight.driver.jdbc.sqlite.JdbcSqliteDriver
import com.lionreader.shared.db.LionReaderDatabase
import java.io.File
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals

/** 15.sqm: bodies that don't say whether they're the full content are downloaded again. */
class FullContentStatusMigrationTest {
    private val file =
        File.createTempFile("schema-v15", ".db").also {
            File("src/commonMain/sqldelight/databases/15.db").copyTo(it, overwrite = true)
        }
    private val driver = JdbcSqliteDriver("jdbc:sqlite:${file.path}")

    @AfterTest
    fun close() {
        driver.close()
        file.delete()
    }

    @Test
    fun onlyBodiesWithoutAFullContentStatusAreOutOfDate() {
        for (sql in
            listOf(
                "INSERT INTO entry(id, type, fetched_at, sort_at, read, starred, body_version) " +
                    "VALUES ('old', 'web', 0, 0, 0, 0, 3), ('new', 'web', 0, 0, 0, 0, 4)",
                "INSERT INTO entry_body(entry_id, content, size, downloaded_at, body_version, " +
                    "full_content_shown, full_content_fetched) " +
                    "VALUES ('old', '<p>A</p>', 8, 0, 3, 0, NULL), ('new', '<p>B</p>', 8, 0, 4, 1, 1)",
            )) {
            driver.execute(null, sql, 0)
        }

        AppSchema.migrate(driver, 15, 16)

        val db = LionReaderDatabase(driver)
        assertEquals(
            listOf("old"),
            db.entryQueries.selectOutdatedBodies(10).executeAsList().map { it.id },
        )
    }
}
