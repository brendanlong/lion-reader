package com.lionreader.app.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import com.lionreader.shared.data.EntryDetail

/**
 * What the article screen knows of each of its pages, changed only through the functions here: the
 * article as its page loaded it (so the bars can follow the page a swipe is heading to), the text
 * its reader extracted to narrate, the paragraph the reader marked in it and the first one on
 * screen, whether its end is on screen, and its summary's and full content's state.
 */
@Stable
internal class ArticlePages(
    shownSummaries: Set<String> = emptySet(),
    fullContentDecided: Set<String> = emptySet(),
) {
    private val entries = mutableStateMapOf<String, EntryDetail>()
    private val spoken = mutableStateMapOf<String, List<String>>()
    private val marks = mutableStateMapOf<String, Int>()
    /** Read only as Listen is pressed, so not state: scrolling recomposes nothing. */
    private val visible = mutableMapOf<String, Int>()
    private var endsShown by mutableStateOf(emptySet<String>())
    /**
     * Summaries the user asked to see; hidden until then, like on the web. Kept across rotation.
     */
    var shownSummaries by mutableStateOf(shownSummaries)
        private set

    private var summarizing by mutableStateOf(emptySet<String>())

    private var fetchingFullContent by mutableStateOf(emptySet<String>())

    /** Which body (full content or not) the user asked each article for during this opening. */
    private val wantedBodies = mutableStateMapOf<String, Boolean>()

    /**
     * Articles whose full content was looked at on first showing: once each per opening, kept
     * across rotation (a fetch can count against the user's quota).
     */
    private val fullContentDecided = fullContentDecided.toMutableSet()

    fun entry(id: String): EntryDetail? = entries[id]

    fun paragraphs(id: String): List<String>? = spoken[id]

    /** The paragraph (of [paragraphs]) the reader marked in [id]. */
    fun marked(id: String): Int? = marks[id]

    /** Where Listen starts in [id]: the marked paragraph, else the first one on screen. */
    fun listenStart(id: String): Int = marks[id] ?: visible[id] ?: 0

    fun endShown(id: String): Boolean = id in endsShown

    /** A page's article, or null when it's gone (and with it, its extracted text). */
    fun loaded(id: String, entry: EntryDetail?) {
        if (entry == null) {
            entries.remove(id)
            spoken.remove(id)
            marks.remove(id)
            visible.remove(id)
            endsShown -= id
        } else {
            entries[id] = entry
        }
    }

    fun extracted(id: String, paragraphs: List<String>) {
        // A mark is a place in the text it was made on.
        if (spoken[id] != paragraphs) marks.remove(id)
        spoken[id] = paragraphs
    }

    /**
     * A tap on [paragraph] while narration is off: marks it, or unmarks it if it's the marked one.
     */
    fun tapped(id: String, paragraph: Int) {
        if (marks[id] == paragraph) marks.remove(id) else marks[id] = paragraph
    }

    /** The first paragraph of [id] on screen, if any is. */
    fun scrolledTo(id: String, paragraph: Int?) {
        if (paragraph == null) visible.remove(id) else visible[id] = paragraph
    }

    /** Narration is on: it has its own place, and marks none when it stops. */
    fun clearMarks() = marks.clear()

    fun showsEnd(id: String, shown: Boolean) {
        endsShown = if (shown) endsShown + id else endsShown - id
    }

    fun summaryShown(id: String): Boolean = id in shownSummaries

    fun isSummarizing(id: String): Boolean = id in summarizing

    fun toggleSummary(id: String) {
        shownSummaries = if (id in shownSummaries) shownSummaries - id else shownSummaries + id
    }

    /** Whether to start summarizing [id]: not if it already is. Its summary shows when done. */
    fun startSummarizing(id: String): Boolean {
        if (id in summarizing) return false
        summarizing += id
        shownSummaries += id
        return true
    }

    fun doneSummarizing(id: String) {
        summarizing -= id
    }

    fun isFetchingFullContent(id: String): Boolean = id in fetchingFullContent

    /**
     * Whether to start changing [id]'s full content, for the body that [showsFullContent] or not:
     * not while it already is. The page takes that body when it comes ([rememberShownArticle]).
     */
    fun startFetchingFullContent(id: String, showsFullContent: Boolean): Boolean {
        if (id in fetchingFullContent) return false
        fetchingFullContent += id
        wantedBodies[id] = showsFullContent
        return true
    }

    /** The body (full content or not) the user asked for [id], or null if they haven't. */
    fun wantedBody(id: String): Boolean? = wantedBodies[id]

    /** Narration reads the body that's showing: one asked for doesn't replace it. */
    fun keepBody(id: String) {
        wantedBodies.remove(id)
    }

    fun doneFetchingFullContent(id: String) {
        fetchingFullContent -= id
    }

    /** Whether [id] showing is its first this opening, when its full content is looked at. */
    fun decideFullContent(id: String): Boolean = fullContentDecided.add(id)

    companion object {
        val saver: Saver<ArticlePages, Any> =
            listSaver(
                save = { listOf(ArrayList(it.shownSummaries), ArrayList(it.fullContentDecided)) },
                restore = { ArticlePages(it[0].toSet(), it[1].toSet()) },
            )
    }
}

@Composable
internal fun rememberArticlePages(visit: Any?): ArticlePages =
    rememberSaveable(visit, saver = ArticlePages.saver) { ArticlePages() }
