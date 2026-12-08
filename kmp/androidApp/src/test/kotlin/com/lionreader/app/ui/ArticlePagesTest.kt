package com.lionreader.app.ui

import androidx.compose.runtime.saveable.SaverScope
import com.lionreader.shared.data.EntryDetail
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ArticlePagesTest {
    private fun entry(id: String) =
        EntryDetail(
            id = id,
            title = "Title $id",
            author = null,
            source = null,
            url = null,
            sortAtMillis = 0,
            read = false,
            starred = false,
            content = "<p>Body</p>",
            showsFullContent = false,
            summary = null,
            fullContent = null,
        )

    @Test
    fun anArticleThatsGoneTakesItsExtractedTextWithIt() {
        val pages = ArticlePages()
        pages.loaded("a", entry("a"))
        pages.extracted("a", listOf("Hello."))
        assertEquals(listOf("Hello."), pages.paragraphs("a"))

        pages.loaded("a", null)
        assertNull(pages.entry("a"))
        assertNull(pages.paragraphs("a"))
    }

    @Test
    fun aTapMarksAParagraphAndASecondTapOnItUnmarksIt() {
        val pages = ArticlePages()
        pages.extracted("a", listOf("One.", "Two.", "Three."))
        pages.tapped("a", 1)
        assertEquals(1, pages.marked("a"))
        assertNull(pages.marked("b"))

        pages.tapped("a", 2)
        assertEquals(2, pages.marked("a"))
        pages.tapped("a", 2)
        assertNull(pages.marked("a"))
    }

    @Test
    fun aMarkLastsWhileItsTextDoesAndNarrationIsOff() {
        val pages = ArticlePages()
        pages.extracted("a", listOf("One.", "Two."))
        pages.tapped("a", 1)
        pages.extracted("a", listOf("One.", "Two."))
        assertEquals(1, pages.marked("a"))

        pages.extracted("a", listOf("Zero.", "One.", "Two."))
        assertNull(pages.marked("a"))

        pages.tapped("a", 1)
        pages.clearMarks()
        assertNull(pages.marked("a"))
    }

    @Test
    fun listenStartsAtTheMarkElseTheFirstParagraphOnScreenElseTheTop() {
        val pages = ArticlePages()
        pages.extracted("a", listOf("One.", "Two.", "Three."))
        assertEquals(0, pages.listenStart("a"))

        pages.scrolledTo("a", 2)
        assertEquals(2, pages.listenStart("a"))
        pages.tapped("a", 1)
        assertEquals(1, pages.listenStart("a"))

        pages.tapped("a", 1)
        pages.scrolledTo("a", null)
        assertEquals(0, pages.listenStart("a"))
    }

    @Test
    fun summarizingStartsOnceAndShowsTheSummary() {
        val pages = ArticlePages()
        assertTrue(pages.startSummarizing("a"))
        assertFalse(pages.startSummarizing("a"))
        assertTrue(pages.isSummarizing("a"))
        assertTrue(pages.summaryShown("a"))

        pages.doneSummarizing("a")
        assertFalse(pages.isSummarizing("a"))
        assertTrue(pages.startSummarizing("a"))
    }

    @Test
    fun summariesStartHiddenToggleAndTheShownOnesAreSaved() {
        val pages = ArticlePages()
        assertFalse(pages.summaryShown("a"))
        pages.toggleSummary("a")
        assertTrue(pages.summaryShown("a"))

        val restored = ArticlePages(pages.shownSummaries)
        assertTrue(restored.summaryShown("a"))
        restored.toggleSummary("a")
        assertFalse(restored.summaryShown("a"))
    }

    @Test
    fun fullContentIsLookedAtOncePerOpeningAcrossRotation() {
        val pages = ArticlePages()
        assertTrue(pages.decideFullContent("a"))
        assertFalse(pages.decideFullContent("a"))

        val restored = with(ArticlePages.saver) { restore(SaverScope { true }.save(pages)!!) }!!
        assertFalse(restored.decideFullContent("a"))
        assertTrue(restored.decideFullContent("b"))
    }

    @Test
    fun theBodyAskedForIsWantedUntilNarrationStartsOnTheOneShowing() {
        val pages = ArticlePages()
        assertTrue(pages.startFetchingFullContent("a", showsFullContent = true))
        assertFalse(pages.startFetchingFullContent("a", showsFullContent = false))
        assertEquals(true, pages.wantedBody("a"))

        pages.keepBody("a")
        assertNull(pages.wantedBody("a"))
    }
}
