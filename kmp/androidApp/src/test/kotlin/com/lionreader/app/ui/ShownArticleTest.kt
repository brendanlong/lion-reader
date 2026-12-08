package com.lionreader.app.ui

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.lionreader.shared.data.EntryDetail
import com.lionreader.shared.data.FullContent
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
// The real Application schedules WorkManager, which these tests don't need.
@Config(application = android.app.Application::class)
class ShownArticleTest {
    @get:Rule val composeRule = createComposeRule()

    private fun entry(
        title: String = "Title",
        content: String? = "<p>Old</p>",
        summary: String? = null,
        read: Boolean = false,
        starred: Boolean = false,
        showsFullContent: Boolean? = false,
        fullContent: FullContent? = null,
    ) =
        EntryDetail(
            "a",
            title,
            null,
            null,
            null,
            0,
            read,
            starred,
            content,
            showsFullContent,
            summary,
            fullContent,
        )

    private fun show(
        latest: EntryDetail,
        wantedBody: Boolean? = null,
    ): Pair<(EntryDetail) -> Unit, () -> EntryDetail?> {
        val state = mutableStateOf(latest)
        var shown: EntryDetail? = null
        composeRule.setContent { shown = rememberShownArticle("a", state.value, wantedBody) }
        return { next: EntryDetail ->
            state.value = next
        } to
            {
                composeRule.waitForIdle()
                shown
            }
    }

    @Test
    fun anEditWaitsForTheNextVisitButReadAndStarredDoNot() {
        val (update, shown) = show(entry())

        update(entry(title = "Edited", content = "<p>New</p>", read = true, starred = true))

        assertEquals(entry(read = true, starred = true), shown())
    }

    @Test
    fun aSummaryArrivingShowsAndOneGoingStays() {
        val (update, shown) = show(entry())

        update(entry(summary = "<p>Short</p>"))
        assertEquals(entry(summary = "<p>Short</p>"), shown())

        // The background download replaced the body, taking the summary with it.
        update(entry(content = "<p>New</p>", summary = null))
        assertEquals(entry(summary = "<p>Short</p>"), shown())
    }

    @Test
    fun untilItsBodyShowsTheArticleFollowsEdits() {
        val (update, shown) = show(entry(content = null))

        update(entry(title = "Edited", content = "<p>New</p>"))

        assertEquals(entry(title = "Edited", content = "<p>New</p>"), shown())
    }

    @Test
    fun theBodyAskedForShows() {
        val (update, shown) = show(entry(), wantedBody = true)

        val full = entry(content = "<p>Full</p>", showsFullContent = true)
        update(full)

        assertEquals(full, shown())
    }

    /** E.g. the server's own fetch of the article, or the setting changed on another device. */
    @Test
    fun fullContentComingInTheBackgroundWaitsForTheNextVisit() {
        val (update, shown) = show(entry())

        update(entry(content = "<p>Full</p>", showsFullContent = true))

        assertEquals(entry(), shown())
    }

    @Test
    fun turningFullContentOnShowsBeforeItsBodyArrives() {
        val (update, shown) = show(entry())
        val on = FullContent("s", enabled = true, needsFetch = true, error = null)

        update(entry(content = "<p>Edited</p>", fullContent = on))

        assertEquals(entry(fullContent = on), shown())
    }

    @Test
    fun turningFullContentOffShowsAnEmptyFeedBody() {
        val (update, shown) =
            show(entry(content = "<p>Full</p>", showsFullContent = true), wantedBody = false)

        update(entry(content = ""))

        assertEquals(entry(content = ""), shown())
    }

    /** A body from before the app kept track, downloaded again while it's open (15.sqm). */
    @Test
    fun anOldBodyLearnsItsVersionWhenTheSameBodyArrives() {
        val (update, shown) = show(entry(showsFullContent = null))

        update(entry(showsFullContent = false))

        assertEquals(entry(showsFullContent = false), shown())
    }
}
