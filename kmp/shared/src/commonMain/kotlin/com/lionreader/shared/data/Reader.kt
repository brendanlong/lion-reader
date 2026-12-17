package com.lionreader.shared.data

import app.cash.sqldelight.coroutines.asFlow
import app.cash.sqldelight.coroutines.mapToList
import app.cash.sqldelight.coroutines.mapToOne
import app.cash.sqldelight.coroutines.mapToOneOrNull
import com.lionreader.shared.api.SAVED_TYPE
import com.lionreader.shared.db.LionReaderDatabase
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext

/** Which list the user is looking at. */
sealed interface ListScope {
    data object All : ListScope

    data object Starred : ListScope

    data object Saved : ListScope

    data class Subscription(val id: String) : ListScope

    data class Tag(val id: String) : ListScope

    /** Feeds without a tag. */
    data object Uncategorized : ListScope

    /** Entries whose read state changed, latest first, as the web's Recently Read. */
    data object RecentlyRead : ListScope
}

data class TimelineItem(
    val id: String,
    val title: String?,
    val summary: String?,
    val source: String?,
    val author: String?,
    val url: String?,
    val sortAtMillis: Long,
    val read: Boolean,
    val starred: Boolean,
)

/** What an article's page shows: the article (null once it's gone), or that it can't be read. */
sealed interface ArticleState {
    data class Shown(val entry: EntryDetail?) : ArticleState

    data object Unreadable : ArticleState
}

data class EntryDetail(
    val id: String,
    val title: String?,
    val author: String?,
    val source: String?,
    val url: String?,
    val sortAtMillis: Long,
    val read: Boolean,
    val starred: Boolean,
    /** Sanitized HTML (the server sanitizes on every read); null until downloaded. */
    val content: String?,
    /**
     * Whether [content] is the article fetched from [url] rather than the feed's; null when not
     * known: no body yet, or one that doesn't say (from before 14.sqm, until it's downloaded
     * again).
     */
    val showsFullContent: Boolean?,
    /** The AI summary, sanitized HTML; null until the user asks for one. */
    val summary: String?,
    /** Null when there's no full content to turn on: no [url], or no subscription (Saved). */
    val fullContent: FullContent?,
    /** Where the user stopped reading it, here or on another device; null when they haven't. */
    val readingPosition: ReadingPosition? = null,
)

/**
 * A place in an article (#2490): the [element] first on screen, as narration numbers them
 * (`data-para-id`), and the start of its text, which finds it again if the numbering shifts (the
 * reader's `lionNarration.restorePosition`). Independent of the screen, so it's shared with the
 * web.
 */
data class ReadingPosition(val element: Int, val fingerprint: String)

/** An entry's full content: its subscription's setting, and the server's fetch of the article. */
data class FullContent(
    val subscriptionId: String,
    val enabled: Boolean,
    /**
     * The body on the device doesn't say the server's last fetch of the article succeeded (it may
     * be out of date, or from before the app kept track): opening it with [enabled] asks the server
     * for it.
     */
    val needsFetch: Boolean,
    /** Why the server's last fetch of the article failed. */
    val error: String?,
)

/** A downloaded body: [content] empty when there's nothing to show. */
private class Body(val content: String, val showsFullContent: Boolean?)

data class NavSubscription(
    val id: String,
    val title: String,
    val unread: Int,
    val tagIds: List<String>,
)

/** A subscription on the device, by its [title] (null until a sync names it). */
data class KnownSubscription(val title: String?)

data class NavTag(val id: String, val name: String, val color: String?, val unread: Int)

data class Navigation(
    val allUnread: Int,
    val starredUnread: Int,
    val savedUnread: Int,
    val tags: List<NavTag>,
    val subscriptions: List<NavSubscription>,
) {
    val uncategorized: List<NavSubscription>
        get() = subscriptions.filter { it.tagIds.isEmpty() }

    fun subscriptionsIn(tagId: String): List<NavSubscription> = subscriptions.filter {
        tagId in it.tagIds
    }
}

/**
 * The UI's view of the offline store: lists, entries, and unread counts, all reflecting unsent
 * changes, plus the user's actions (recorded in the outbox; [onLocalChange] should schedule a
 * flush).
 */
class Reader(
    private val db: LionReaderDatabase,
    private val now: () -> Long,
    private val context: CoroutineContext,
    private val onLocalChange: () -> Unit,
) {
    /**
     * One list, in [sort] (Recently Read by when it was read, either way round; Position only in a
     * subscription's list, by date elsewhere). Entries in [keepIds] stay even once read (with
     * [unreadOnly]) or unstarred (in Starred), so an entry the user just read or swiped doesn't
     * vanish from under them (the web keeps list membership until the list is reloaded).
     */
    fun timeline(
        scope: ListScope,
        unreadOnly: Boolean,
        sort: ListSort,
        keepIds: Collection<String>,
        limit: Long,
    ): Flow<List<TimelineItem>> {
        val queries = db.entryQueries
        val filter = ScopeFilter(scope)
        val unread = if (unreadOnly) 1L else 0L
        val subscriptionId = filter.subscriptionId
        val query =
            when {
                scope == ListScope.RecentlyRead ->
                    // Read and unread alike: it's the list of what was read.
                    if (sort == ListSort.OLDEST) {
                        queries.selectRecentlyReadOldestFirst(limit, ::timelineItem)
                    } else {
                        queries.selectRecentlyRead(limit, ::timelineItem)
                    }
                sort.field == SortField.POSITION && subscriptionId != null ->
                    queries.selectTimelineByPosition(
                        subscriptionId = subscriptionId,
                        unreadOnly = unread,
                        keepIds = keepIds,
                        lastFirst = (sort == ListSort.LAST).toLong(),
                        limit = limit,
                        mapper = ::timelineItem,
                    )
                sort.field == SortField.SCORE ->
                    queries.selectTimelineByScore(
                        subscriptionId = subscriptionId,
                        tagId = filter.tagId,
                        starredOnly = filter.starredOnly,
                        uncategorizedOnly = filter.uncategorizedOnly,
                        unreadOnly = unread,
                        keepIds = keepIds,
                        lowestFirst = (sort == ListSort.LOWEST).toLong(),
                        limit = limit,
                        mapper = ::timelineItem,
                    )
                sort == ListSort.OLDEST ->
                    queries.selectTimelineOldestFirst(
                        subscriptionId = subscriptionId,
                        tagId = filter.tagId,
                        starredOnly = filter.starredOnly,
                        uncategorizedOnly = filter.uncategorizedOnly,
                        unreadOnly = unread,
                        keepIds = keepIds,
                        limit = limit,
                        mapper = ::timelineItem,
                    )
                else ->
                    queries.selectTimeline(
                        subscriptionId = subscriptionId,
                        tagId = filter.tagId,
                        starredOnly = filter.starredOnly,
                        uncategorizedOnly = filter.uncategorizedOnly,
                        unreadOnly = unread,
                        keepIds = keepIds,
                        limit = limit,
                        mapper = ::timelineItem,
                    )
            }
        return query.asFlow().mapToList(context)
    }

    /**
     * Which orders besides date [timeline]'s list has values for, on the device: Score if any of
     * its entries has one, Position if any of a subscription's does (only a collection's do).
     * Recently Read has neither: it's ordered by when entries were read.
     */
    fun sortable(
        scope: ListScope,
        unreadOnly: Boolean,
        keepIds: Collection<String>,
    ): Flow<Sortable> {
        if (scope == ListScope.RecentlyRead) return flowOf(Sortable.DATE_ONLY)
        val filter = ScopeFilter(scope)
        return db.entryQueries
            .sortable(
                subscriptionId = filter.subscriptionId,
                tagId = filter.tagId,
                starredOnly = filter.starredOnly,
                uncategorizedOnly = filter.uncategorizedOnly,
                unreadOnly = unreadOnly.toLong(),
                keepIds = keepIds,
            ) { score, position ->
                Sortable(score = score, position = position)
            }
            .asFlow()
            .mapToOne(context)
    }

    /** How long [timeline]'s list is with no limit: all of it on the device. */
    fun timelineCount(
        scope: ListScope,
        unreadOnly: Boolean,
        keepIds: Collection<String>,
    ): Flow<Long> {
        val queries = db.entryQueries
        val filter = ScopeFilter(scope)
        val query =
            if (scope == ListScope.RecentlyRead) queries.countRecentlyRead()
            else
                queries.countTimeline(
                    subscriptionId = filter.subscriptionId,
                    tagId = filter.tagId,
                    starredOnly = filter.starredOnly,
                    uncategorizedOnly = filter.uncategorizedOnly,
                    unreadOnly = if (unreadOnly) 1L else 0L,
                    keepIds = keepIds,
                )
        return query.asFlow().mapToOne(context)
    }

    private fun timelineItem(
        id: String,
        url: String?,
        title: String?,
        author: String?,
        summary: String?,
        type: String,
        siteName: String?,
        feedTitle: String?,
        sortAt: Long,
        read: Long,
        starred: Long,
    ) =
        TimelineItem(
            id = id,
            title = title,
            summary = summary,
            source = entrySource(type, siteName, feedTitle),
            author = author,
            url = url,
            sortAtMillis = sortAt,
            read = read == 1L,
            starred = starred == 1L,
        )

    /**
     * [entry] for its page, where failing to read it (on Android, a row bigger than the cursor
     * window) is [ArticleState.Unreadable] rather than a crash, and ends the flow: leaving the page
     * and coming back reads it again. A cancellation (the session closing under it) still cancels.
     */
    fun article(id: String): Flow<ArticleState> =
        entry(id)
            .map<EntryDetail?, ArticleState> { ArticleState.Shown(it) }
            .catch { e ->
                if (e is CancellationException) throw e
                emit(ArticleState.Unreadable)
            }

    /**
     * The entry, live, but its body read again only when which body is stored changes (none, one
     * with nothing to show, the feed's or the full content): a page keeps the body it first showed
     * until full content comes or goes, and SQLDelight re-runs a query on any change to its tables,
     * so a live body would be read again on every read, star and download (each one, during a
     * sync).
     */
    fun entry(id: String): Flow<EntryDetail?> =
        combine(
            db.entryQueries.selectById(id).asFlow().mapToOneOrNull(context),
            db.bodyQueries
                .variant(id)
                .asFlow()
                .mapToOneOrNull(context)
                .distinctUntilChanged()
                .map { variant ->
                    variant?.let {
                        withContext(context) {
                            Body(
                                db.bodyQueries.content(id).executeAsOneOrNull() ?: "",
                                (it.full_content_shown == 1L).takeIf { _ -> !it.unknown },
                            )
                        }
                    }
                },
            db.bodyQueries.fullContent(id).asFlow().mapToOneOrNull(context),
            db.readingPositionQueries
                .selectForEntry(id) { element, fingerprint ->
                    ReadingPosition(element.toInt(), fingerprint)
                }
                .asFlow()
                .mapToOneOrNull(context),
        ) { row, body, fullContent, position ->
            row?.let {
                EntryDetail(
                    id = it.id,
                    title = it.title,
                    author = it.author,
                    source = entrySource(it.type, it.site_name, it.feed_title),
                    url = it.url,
                    sortAtMillis = it.sort_at,
                    read = it.effective_read == 1L,
                    starred = it.effective_starred == 1L,
                    content = body?.content,
                    showsFullContent = body?.showsFullContent,
                    summary = it.ai_summary,
                    fullContent =
                        fullContent
                            ?.takeIf { row.url != null }
                            ?.let { f ->
                                FullContent(
                                    subscriptionId = f.subscription_id,
                                    enabled = f.fetch_full_content == 1L,
                                    needsFetch = f.full_content_fetched != 1L,
                                    error = f.full_content_error,
                                )
                            },
                    readingPosition = position,
                )
            }
        }

    /**
     * Articles on the device matching what the user typed (see [searchQuery]), newest first, read
     * or not (and nothing the device doesn't have): titles, authors, feeds, summaries and
     * downloaded bodies.
     */
    fun search(text: String, limit: Long): Flow<List<TimelineItem>> {
        val query = searchQuery(text) ?: return flowOf(emptyList())
        return db.searchQueries.search(query, limit, ::timelineItem).asFlow().mapToList(context)
    }

    /**
     * Lists and their unread counts, counted over the device's entries (unsent changes included),
     * never taken from the server: its counts include unread entries outside the offline window,
     * which the app never shows.
     */
    fun navigation(): Flow<Navigation> {
        val subs = db.subscriptionQueries
        val entries = db.entryQueries
        return combine(
            subs.selectSubscriptions().asFlow().mapToList(context),
            subs.selectTags().asFlow().mapToList(context),
            subs.selectSubscriptionTags().asFlow().mapToList(context),
            entries.unreadTotals().asFlow().mapToOne(context),
            combine(
                entries.unreadBySubscription().asFlow().mapToList(context),
                entries.unreadByTag().asFlow().mapToList(context),
                ::Pair,
            ),
        ) { subscriptions, tags, links, totals, (bySubscription, byTag) ->
            val tagsBySub = links.groupBy({ it.subscription_id }, { it.tag_id })
            val subUnread = bySubscription.associate { it.subscription_id to it.unread.toInt() }
            val tagUnread = byTag.associate { it.tag_id to it.unread.toInt() }
            Navigation(
                allUnread = totals.all_unread.toInt(),
                starredUnread = totals.starred_unread.toInt(),
                savedUnread = subUnread[SAVED_SUBSCRIPTION_ID] ?: 0,
                tags = tags.map { NavTag(it.id, it.name, it.color, tagUnread[it.id] ?: 0) },
                subscriptions =
                    subscriptions.map {
                        NavSubscription(
                            id = it.id,
                            title = it.title ?: it.url ?: "Untitled",
                            unread = subUnread[it.id] ?: 0,
                            tagIds = tagsBySub[it.id].orEmpty(),
                        )
                    },
            )
        }
    }

    suspend fun setRead(ids: Collection<String>, read: Boolean) {
        withContext(context) {
            val time = now()
            db.transaction {
                ids.forEach { db.outboxQueries.putState(it, "read", read.toLong(), time) }
            }
        }
        onLocalChange()
    }

    suspend fun setStarred(id: String, starred: Boolean) {
        withContext(context) { db.outboxQueries.putState(id, "starred", starred.toLong(), now()) }
        onLocalChange()
    }

    /**
     * The user moved to [position] in [entryId] [at] (the device's clock): kept, and sent to the
     * server.
     */
    suspend fun saveReadingPosition(entryId: String, position: ReadingPosition, at: Long) {
        withContext(context) {
            val queries = db.readingPositionQueries
            val element = position.element.toLong()
            db.transaction {
                queries.insertIgnore(entryId, element, position.fingerprint, at, 1)
                queries.updateLocal(element, position.fingerprint, at, entryId)
            }
        }
        onLocalChange()
    }

    suspend fun markOpened(id: String) =
        withContext(context) { db.entryQueries.markOpened(now(), id) }

    /**
     * The unread entries of [scope] on the device: what mark-all-read marks (with [setRead]),
     * rather than everything unread the server has, as the counts are the device's ([navigation]).
     * Taken when the user is asked to confirm, so entries a sync adds meanwhile aren't marked
     * unseen.
     */
    suspend fun unreadIds(scope: ListScope): List<String> =
        withContext(context) { queryUnreadIds(scope) }

    /** The subscription [id] if the device has it, or null. */
    suspend fun knownSubscription(id: String): KnownSubscription? =
        withContext(context) {
            db.subscriptionQueries.subscriptionTitleById(id).executeAsOneOrNull()?.let {
                KnownSubscription(it.title)
            }
        }

    /** A subscription the device has to the feed at [url], or null. */
    suspend fun knownSubscriptionTo(url: String): KnownSubscription? =
        withContext(context) {
            db.subscriptionQueries.subscriptionTitleByUrl(url).executeAsOneOrNull()?.let {
                KnownSubscription(it.title)
            }
        }

    private fun queryUnreadIds(scope: ListScope): List<String> {
        val filter = ScopeFilter(scope)
        return db.entryQueries
            .unreadIdsInScope(
                subscriptionId = filter.subscriptionId,
                tagId = filter.tagId,
                starredOnly = filter.starredOnly,
                uncategorizedOnly = filter.uncategorizedOnly,
                recentlyReadOnly = if (scope == ListScope.RecentlyRead) 1L else 0L,
            )
            .executeAsList()
    }
}

/**
 * The source shown for an entry, as on the web: a saved article's site, since its feed title is
 * always "Saved Articles"; anything else's feed (its subscription's title).
 */
internal fun entrySource(type: String, siteName: String?, feedTitle: String?): String? =
    if (type == SAVED_TYPE) siteName ?: feedTitle else feedTitle ?: siteName

/** A list's filter arguments to the queries over one list (`selectTimeline` and the rest). */
private class ScopeFilter(scope: ListScope) {
    val subscriptionId =
        when (scope) {
            is ListScope.Subscription -> scope.id
            ListScope.Saved -> SAVED_SUBSCRIPTION_ID
            else -> null
        }
    val tagId = (scope as? ListScope.Tag)?.id
    val starredOnly = if (scope == ListScope.Starred) 1L else 0L
    val uncategorizedOnly = if (scope == ListScope.Uncategorized) 1L else 0L
}
