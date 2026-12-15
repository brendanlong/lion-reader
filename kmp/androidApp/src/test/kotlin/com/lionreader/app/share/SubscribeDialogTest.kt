package com.lionreader.app.share

import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lionreader.shared.account.SubscribeState
import com.lionreader.shared.api.FeedPreview
import com.lionreader.shared.api.FeedPreviewEntry
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
// The real Application schedules WorkManager, which these tests don't need.
@Config(application = android.app.Application::class)
class SubscribeDialogTest {
    @get:Rule val composeRule = createComposeRule()

    private val calls = mutableListOf<String>()

    private val feed =
        FeedPreview(
            url = "https://www.blog.example/feed.xml",
            title = "A Blog",
            sampleEntries = (1..5).map { FeedPreviewEntry("Post $it") },
        )

    private fun show(state: SubscribeState) {
        composeRule.setContent {
            SubscribeDialog(
                state,
                onSubscribe = { calls += "subscribe" },
                onRetry = { calls += "retry" },
                onOpenApp = { calls += "open app" },
                onClose = { calls += "close" },
            )
        }
    }

    @Test
    fun thePreviewNamesTheFeedAndItsLatestEntriesAndSubscribesOnConfirm() {
        show(SubscribeState.Ready(feed))

        composeRule.onNodeWithText("A Blog").assertExists()
        composeRule.onNodeWithText("blog.example").assertExists()
        composeRule.onNodeWithText("Post 3").assertExists()
        composeRule.onNodeWithText("Post 4").assertDoesNotExist()
        composeRule.onNodeWithText("Subscribe").performClick()

        assertEquals(listOf("subscribe"), calls)
    }

    @Test
    fun whileSubscribingTheButtonStaysButCantBeTappedAgain() {
        show(SubscribeState.Ready(feed, subscribing = true))

        composeRule.onNodeWithText("Subscribing…").assertIsNotEnabled()
    }

    @Test
    fun aFailureOffersWhatCanFixIt() {
        show(SubscribeState.Failed("Offline", canRetry = true))
        composeRule.onNodeWithText("Try again").performClick()

        assertEquals(listOf("retry"), calls)
    }

    @Test
    fun signedOutOffersToOpenTheApp() {
        show(SubscribeState.Failed("Sign in", needsSignIn = true))
        composeRule.onNodeWithText("Open Lion Reader").performClick()

        assertEquals(listOf("open app"), calls)
    }

    @Test
    fun subscribingClosesTheDialogOnItsOwn() {
        composeRule.mainClock.autoAdvance = false
        show(SubscribeState.Subscribed("A Blog"))
        composeRule.onNodeWithText("Subscribed to “A Blog”.").assertExists()
        assertEquals(emptyList<String>(), calls)

        composeRule.mainClock.advanceTimeBy(10_000)

        assertEquals(listOf("close"), calls)
    }
}
