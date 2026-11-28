package com.lionreader.app.ui

import android.app.Application
import android.content.Context
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.Configuration
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import app.cash.sqldelight.driver.android.AndroidSqliteDriver
import com.lionreader.app.AppGraph
import com.lionreader.app.EntryKey
import com.lionreader.shared.account.AccountSession
import com.lionreader.shared.data.AppSchema
import com.lionreader.shared.db.LionReaderDatabase
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.headersOf
import java.io.IOException
import kotlinx.coroutines.runBlocking
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** The article screen offline, opening an article whose body was never downloaded. */
@RunWith(AndroidJUnit4::class)
// The real Application builds its own AppGraph and schedules WorkManager.
@Config(application = Application::class)
class MissingBodyShownTest {
    @get:Rule val composeRule = createComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()

    /** Signs in, then nothing else answers: the device is offline. */
    private val http =
        HttpClient(
            MockEngine { request ->
                val json = headersOf(HttpHeaders.ContentType, "application/json")
                when (request.url.encodedPath) {
                    "/oauth/token" ->
                        respond(
                            """{"access_token":"a","refresh_token":"r","expires_in":3600}""",
                            headers = json,
                        )
                    "/api/v1/auth/me" ->
                        respond("""{"user":{"id":"u","email":"u@example.com"}}""", headers = json)
                    else -> throw IOException("offline")
                }
            }
        )

    @Before
    fun setUp() {
        WorkManagerTestInitHelper.initializeTestWorkManager(
            context,
            Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
        )
    }

    private fun AppGraph.signIn(): AccountSession {
        val request = runBlocking { accounts.startSignIn("https://lionreader.example") }
        accounts.completeSignIn(
            "${accounts.connection.value.auth.redirectUri}?code=u&state=${request.state}"
        )
        composeRule.waitUntil(5_000) { accounts.account.value?.confirmed?.value == true }
        return accounts.account.value!!
    }

    @Test
    fun anArticleNotDownloadedSaysSoOnScreen() {
        val graph = AppGraph(context, http)
        val account = graph.signIn()
        AndroidSqliteDriver(AppSchema, context, account.dbName).use { driver ->
            with(LionReaderDatabase(driver).entryQueries) {
                insertIgnore("a", "web", 0, 0, 0, 0)
                updateMetadata("Never downloaded", null, null, null, null, null, "a")
            }
        }
        val opened = EntryKey("a", listOf("a"))

        composeRule.setContent {
            EntryScreen(
                graph,
                account,
                opened,
                onShown = {},
                onBack = {},
                besideList = false,
                shown = true,
                emptied = false,
                prefetched = { null },
                onReady = {},
            )
        }

        composeRule.waitUntil(5_000) {
            composeRule
                .onAllNodesWithText("Connect to the internet to read it", substring = true)
                .fetchSemanticsNodes()
                .isNotEmpty()
        }
        composeRule
            .onNodeWithText("Connect to the internet to read it", substring = true)
            .assertIsDisplayed()
    }
}
