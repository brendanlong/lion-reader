package com.lionreader.app.ui

import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lionreader.shared.data.FullContent
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
// The real Application schedules WorkManager, which these tests don't need.
@Config(application = android.app.Application::class)
class ContentVersionButtonTest {
    @get:Rule val composeRule = createComposeRule()

    private val picked = mutableListOf<String>()

    private fun show(fullContent: FullContent) {
        composeRule.setContent {
            ContentVersionButton(
                fullContent,
                fetching = false,
                onSelect = { picked += if (it) "full" else "feed" },
                onRetry = { picked += "retry" },
            )
        }
    }

    @Test
    fun pickingTheOtherVersionSwitchesToIt() {
        show(FullContent("s", enabled = false, needsFetch = true, error = null))

        composeRule.onNodeWithContentDescription("Article version: Feed content").performClick()
        composeRule.onNodeWithText("Full content").performClick()

        assertEquals(listOf("full"), picked)
    }

    @Test
    fun pickingTheVersionShowingDoesNothing() {
        show(FullContent("s", enabled = true, needsFetch = false, error = null))

        composeRule.onNodeWithContentDescription("Article version: Full content").performClick()
        composeRule.onNodeWithText("Full content").performClick()

        assertEquals(emptyList<String>(), picked)
    }

    @Test
    fun afterAFailedFetchTheMenuSaysWhyAndPickingFullContentRetries() {
        show(FullContent("s", enabled = true, needsFetch = true, error = "HTTP 404"))

        composeRule
            .onNodeWithContentDescription("Article version: Full content, couldn't be fetched")
            .performClick()
        composeRule
            .onNodeWithText("Couldn't be fetched (HTTP 404). Choose it to try again.")
            .assertExists()
        composeRule.onNodeWithText("Full content").performClick()

        assertEquals(listOf("retry"), picked)
    }
}
