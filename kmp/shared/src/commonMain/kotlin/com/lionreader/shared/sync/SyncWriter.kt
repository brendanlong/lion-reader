package com.lionreader.shared.sync

import app.cash.sqldelight.db.SqlDriver
import com.lionreader.shared.api.BulkStateResponse
import com.lionreader.shared.api.EntryListItem
import com.lionreader.shared.api.FullEntry
import com.lionreader.shared.api.ServerReadingPosition
import com.lionreader.shared.api.Subscription
import com.lionreader.shared.api.SubscriptionPage
import com.lionreader.shared.api.SyncCursors
import com.lionreader.shared.api.SyncEvent
import com.lionreader.shared.api.TagList
import com.lionreader.shared.data.LocalStore
import com.lionreader.shared.data.indexBody
import com.lionreader.shared.data.parseMillis
import com.lionreader.shared.data.searchText
import com.lionreader.shared.data.toLong
import com.lionreader.shared.db.LionReaderDatabase
import com.lionreader.shared.db.Outbox_state
import com.lionreader.shared.db.Ranked
import com.lionreader.shared.db.Reading_position
import com.lionreader.shared.db.SelectMissingContent
import okio.utf8Size

/** One `sync.changes` page with everything it needs already fetched. */
internal class PulledPage(
    val events: List<SyncEvent>,
    val deletedIds: List<String>,
    val cursors: SyncCursors,
    val hasMore: Boolean,
    /** The cursors the catch-up this page is part of started from. */
    val catchUpStart: SyncCursors,
    /**
     * Entries fetched whole, as the server has them now: ones the events mention that aren't on the
     * device, and ones it has that new-entry events mention. See [SyncEngine] `fetchPage`.
     */
    val fetchedEntries: List<FullEntry>,
    /** Older entries of feeds the page resubscribes to (they predate the cursor). */
    val resubscribedEntries: List<EntryListItem>,
)

/**
 * Every write the sync makes, each one transaction. Deliberately has no API and nothing here
 * suspends: whatever a commit needs is fetched before it by [SyncEngine], so a cursor can never be
 * committed ahead of data a later request was supposed to bring.
 *
 * Table ownership: `entry` metadata, memberships, subscriptions, tags and cursors are written here
 * under the sync lock, and `entry` state here too, merged by change time, also by sends outside it
 * ([commitSent]); bodies only by [storeBodies] and summaries only by [storeSummary] and, when the
 * body they summarized is replaced, [storeBodies] (version-guarded, so safe outside the lock, and
 * deleted here with their entry); the outbox by `Reader` (and cleared here once sent); reading
 * positions by `Reader`, and here as the server answers ([commitSentPosition],
 * [mergeServerPosition]: guarded by what's stored, so safe outside the lock).
 */
internal class SyncWriter(private val driver: SqlDriver) {
    private val db = LionReaderDatabase(driver)
    private val store = LocalStore(db)

    val cursors: SyncCursors?
        get() = store.cursors

    val bootstrapCursors: SyncCursors?
        get() = store.bootstrapCursors

    val catchUpStart: SyncCursors?
        get() = store.catchUpStart

    fun entryExists(id: String): Boolean = store.entryExists(id)

    // ---- Bootstrap -------------------------------------------------------

    fun startBootstrap(start: SyncCursors) = db.transaction {
        store.clearSynced()
        store.bootstrapCursors = start
    }

    fun saveSubscriptions(page: SubscriptionPage) = db.transaction {
        page.items.forEach(store::upsertSubscription)
        db.entryQueries.refreshFeedTitles()
    }

    /** Whether the device doesn't know the Saved subscription's server id yet. */
    val savedSubscriptionUnknown: Boolean
        get() = store.savedServerId == null

    /** The ids of the subscriptions on the device. */
    fun subscriptionIds(): Set<String> =
        db.subscriptionQueries.selectSubscriptions().executeAsList().map { it.id }.toSet()

    /** A subscription as the server answered a change to it. */
    fun saveSubscription(subscription: Subscription) = db.transaction {
        store.upsertSubscription(subscription)
        db.entryQueries.refreshFeedTitlesFor(subscription.id)
    }

    fun saveTags(tags: TagList) = db.transaction { tags.items.forEach(store::upsertTag) }

    fun saveEntries(items: List<EntryListItem>) = db.transaction {
        items.forEach(store::upsertEntry)
    }

    val windowListedDays: Int?
        get() = store.windowListedDays

    val windowListCursor: String?
        get() = store.windowListCursor

    /** Saves a page of the window's entries, and where the listing goes on from. */
    fun saveWindowPage(items: List<EntryListItem>, next: String?) = db.transaction {
        items.forEach(store::upsertEntry)
        store.windowListCursor = next
    }

    fun finishWindowListing(days: Int) = db.transaction {
        store.windowListedDays = days
        store.windowListCursor = null
    }

    /** Recently Read is fetched again, back to the window's start. */
    fun refetchRecentlyRead() = db.transaction { store.recentlyReadSeen = null }

    val starredAndSavedListed: Boolean
        get() = store.starredAndSavedListed

    fun finishStarredAndSaved() = db.transaction { store.starredAndSavedListed = true }

    val collectionsListed: Boolean
        get() = store.collectionsListed

    /**
     * Saves a page of a collection's articles, with their membership in it. The [first] page
     * replaces what the device had for the collection.
     */
    fun saveCollectionPage(collectionId: String, items: List<EntryListItem>, first: Boolean) =
        db.transaction {
            if (first) db.subscriptionEntryQueries.deleteForSubscription(collectionId)
            for (item in items) {
                store.upsertEntry(item)
                db.subscriptionEntryQueries.insertIgnore(collectionId, item.id)
            }
        }

    fun finishCollections() = db.transaction { store.collectionsListed = true }

    val scoresListed: Boolean
        get() = store.scoresListed

    /** Saves the scores of a page of scored entries, for those on the device. */
    fun saveScores(items: List<EntryListItem>) = db.transaction {
        for (item in items) item.rankings?.let { db.entryQueries.updateScore(it.score, item.id) }
    }

    fun finishScores() = db.transaction { store.scoresListed = true }

    var recentlyReadSeen: Long?
        get() = store.recentlyReadSeen
        set(value) {
            store.recentlyReadSeen = value
        }

    /**
     * Saves a page of the server's Recently Read, like any list page, keeping only entries read
     * since [windowStart] (retention would drop the rest).
     */
    fun saveRecentlyRead(items: List<EntryListItem>, windowStart: Long) = db.transaction {
        val recent = items.filter { item ->
            item.readChangedAt?.let { parseMillis(it) >= windowStart } == true
        }
        recent.forEach(store::upsertEntry)
    }

    fun finishBootstrap(start: SyncCursors) = db.transaction {
        store.cursors = start
        store.bootstrapCursors = null
        // Its entries came with their scores.
        store.scoresListed = true
    }

    /** A resync starts over from a fresh bootstrap (the outbox is kept). */
    fun forgetCursors() = db.transaction { store.cursors = null }

    // ---- Pull ------------------------------------------------------------

    /**
     * Commits [page], then stores the bodies of its whole-fetched entries the way downloads do
     * ([storeBodies]), a transaction each, so the page's transaction stays short.
     */
    fun commitPage(page: PulledPage, now: Long) {
        val versions = db.transactionWithResult { commitPageInTransaction(page) }
        storeBodies(page.fetchedEntries, emptyList(), versions, now)
    }

    /** Commits [page], returning the body version to store each fetched entry's body at. */
    private fun commitPageInTransaction(page: PulledPage): Map<String, Long> {
        page.deletedIds.forEach(store::deleteEntry)
        // Memberships before the events, as the server has them now: an unsubscribe in the same
        // page keeps what's still in another subscription.
        for ((entryId, reported) in page.events.reportedMemberships()) {
            val (ids, positions) = reported
            if (store.entryExists(entryId)) store.setMemberships(entryId, ids, positions)
        }
        page.events.forEach(::apply)
        for (entry in page.fetchedEntries) {
            store.upsertEntry(
                entry.id,
                entry.subscriptionId,
                entry.type,
                entry.url,
                entry.title,
                entry.author,
                entry.summary,
                entry.siteName,
                entry.feedTitle,
                entry.publishedAt,
                entry.fetchedAt,
                entry.read,
                entry.starred,
                entry.readChangedAt,
                entry.starredChangedAt,
                entry.subscriptionIds,
                entry.rankings,
            )
            // The fetched body is current: it replaces the old one and wins
            // over any download already in flight.
            db.entryQueries.bumpBodyVersion(entry.id)
        }
        val versions = page.fetchedEntries.associate { it.id to (bodyVersion(it.id) ?: 0L) }
        page.resubscribedEntries.forEach(store::upsertEntry)
        store.cursors = page.cursors
        store.catchUpStart = if (page.hasMore) page.catchUpStart else null
        return versions
    }

    private fun apply(event: SyncEvent) {
        when (event) {
            is SyncEvent.NewEntry -> {
                val entry = event.entry
                if (entry != null) {
                    store.upsertEntry(
                        event.entryId,
                        event.subscriptionId,
                        entry.type,
                        entry.url,
                        entry.title,
                        entry.author,
                        entry.summary,
                        entry.siteName,
                        entry.feedTitle,
                        entry.publishedAt,
                        entry.fetchedAt,
                        entry.read ?: false,
                        entry.starred ?: false,
                        entry.readChangedAt,
                        entry.starredChangedAt,
                        event.subscriptionIds,
                        // A new entry has none yet; one already here keeps its own.
                        rankings = null,
                    )
                }
            }
            is SyncEvent.EntryUpdated ->
                with(event.metadata) {
                    val published = publishedAt?.let(::parseMillis)
                    db.entryQueries.updateMetadata(
                        title,
                        author,
                        summary,
                        url,
                        published,
                        published,
                        event.entryId,
                    )
                    // The body may have changed too: this makes it, and any
                    // download that started before now, out of date, to
                    // download again (it stays until then).
                    db.entryQueries.bumpBodyVersion(event.entryId)
                }
            is SyncEvent.EntryStateChanged -> {
                val entry = event.entry
                when {
                    store.entryExists(event.entryId) -> {
                        store.applyServerState(
                            event.entryId,
                            event.read,
                            event.starred,
                            event.readChangedAt,
                            event.starredChangedAt,
                        )
                        // Its memberships again, for their positions: an entry new in this page
                        // (its new_entry, which has none, came first) wasn't here for them.
                        event.rankings?.let {
                            store.setMemberships(event.entryId, event.subscriptionIds, it.positions)
                            db.entryQueries.updateScore(it.score, event.entryId)
                        }
                    }
                    entry != null ->
                        store.upsertEntry(
                            event.entryId,
                            event.subscriptionId,
                            entry.type,
                            entry.url,
                            entry.title,
                            entry.author,
                            entry.summary,
                            entry.siteName,
                            entry.feedTitle,
                            entry.publishedAt,
                            entry.fetchedAt,
                            event.read,
                            event.starred,
                            event.readChangedAt,
                            event.starredChangedAt,
                            event.subscriptionIds,
                            event.rankings,
                        )
                }
            }
            is SyncEvent.SubscriptionCreated -> {
                // Without a row, SyncEngine listed subscriptions for the page.
                event.row?.let(store::upsertSubscription)
                db.entryQueries.refreshFeedTitlesFor(event.subscriptionId)
            }
            is SyncEvent.SubscriptionUpdated -> {
                // As for SubscriptionCreated.
                event.row?.let(store::upsertSubscription)
                db.entryQueries.refreshFeedTitlesFor(event.subscriptionId)
            }
            is SyncEvent.SubscriptionDeleted -> {
                store.deleteSubscription(event.subscriptionId)
            }
            is SyncEvent.TagCreated -> store.upsertTag(event.tag)
            is SyncEvent.TagUpdated -> store.upsertTag(event.tag)
            is SyncEvent.TagDeleted -> store.deleteTag(event.tagId)
        }
    }

    // ---- Outbox ----------------------------------------------------------

    /**
     * Records a sent batch: the server's answer merges into the local server state (by change time,
     * as everything the server reports does), and each change is removed unless the user changed it
     * again meanwhile. A null [response] means the server rejected the batch; the changes are
     * dropped so one bad item can't stall the queue.
     */
    fun commitSent(batch: List<Outbox_state>, response: BulkStateResponse?) = db.transaction {
        // One it leaves out is no longer visible to the user: the pull after the send reports it
        // gone, in order with what a sync meanwhile may have brought back.
        response?.entries?.forEach {
            store.applyServerState(
                it.id,
                it.read,
                it.starred,
                it.readChangedAt,
                it.starredChangedAt,
            )
        }
        batch.forEach {
            db.outboxQueries.deleteStateIfUnchanged(
                it.entry_id,
                it.field_,
                it.value_,
                it.changed_at,
            )
        }
    }

    /**
     * Records a sent reading position: the server's answer (the position it stores, which may be a
     * later one from elsewhere) replaces it unless the user moved again meanwhile. A null [stored]
     * means the server rejected it; it's dropped, as [commitSent] drops a rejected change.
     */
    fun commitSentPosition(sent: Reading_position, stored: ServerReadingPosition?) {
        val queries = db.readingPositionQueries
        if (stored == null) {
            queries.markSentIfUnchanged(
                sent.entry_id,
                sent.element,
                sent.fingerprint,
                sent.updated_at,
            )
        } else {
            queries.updateSent(
                element = stored.element.toLong(),
                fingerprint = stored.fingerprint,
                updatedAt = parseMillis(stored.updatedAt),
                entryId = sent.entry_id,
                sentElement = sent.element,
                sentFingerprint = sent.fingerprint,
                sentAt = sent.updated_at,
            )
        }
    }

    /** The server's position in an entry, in place of the device's if it's newer. */
    fun mergeServerPosition(entryId: String, position: ServerReadingPosition) = db.transaction {
        val element = position.element.toLong()
        val at = parseMillis(position.updatedAt)
        db.readingPositionQueries.insertIgnore(entryId, element, position.fingerprint, at, 0)
        db.readingPositionQueries.updateIfNewer(element, position.fingerprint, at, entryId)
    }

    // ---- Bodies and retention -------------------------------------------

    /**
     * Stores downloaded bodies, and an empty one for each [missing] id (asked for but not returned:
     * no longer visible) so it isn't requested again, each at the [versions] its entry had when the
     * download started ([putBody] says which are kept). Never touches `entry`, which is why it's
     * safe outside the sync lock. A transaction per body, as nothing ties them together: storing
     * the body of the article the user is waiting on ([SyncEngine.ensureContent]) then waits behind
     * one body's write at most, not a batch's.
     */
    fun storeBodies(
        fetched: List<FullEntry>,
        missing: List<String>,
        versions: Map<String, Long>,
        now: Long,
    ) {
        val texts = searchTexts(fetched)
        for (entry in fetched) {
            db.transaction {
                storeBodiesInTransaction(listOf(entry), texts, emptyList(), versions, now)
            }
        }
        if (missing.isNotEmpty()) {
            db.transaction { storeBodiesInTransaction(emptyList(), texts, missing, versions, now) }
        }
    }

    /** Each body's [searchText], worked out before the write transaction to keep it short. */
    private fun searchTexts(entries: List<FullEntry>): Map<String, String> = entries.associate {
        it.id to searchText(it.content ?: "")
    }

    private fun storeBodiesInTransaction(
        fetched: List<FullEntry>,
        texts: Map<String, String>,
        missing: List<String>,
        versions: Map<String, Long>,
        now: Long,
    ) {
        for (entry in fetched) {
            val version = versions[entry.id] ?: continue
            val content = entry.content ?: ""
            val text = texts.getValue(entry.id)
            // The search index's copy of the text counts against the budget too. SQLite stores
            // both as UTF-8.
            val size = content.utf8Size() + text.utf8Size()
            val fullContent =
                FullContentStatus(
                    shown = entry.showsFullContent,
                    fetched = entry.fullContentFetchedAt != null && entry.fullContentError == null,
                    error = entry.fullContentError,
                )
            putBody(entry.id, content, size, text, version, now, fullContent)
        }
        missing.forEach { id ->
            versions[id]?.let { putBody(id, "", 0, "", it, now, FullContentStatus.UNKNOWN) }
        }
    }

    /**
     * Stores a body downloaded at [version] in place of an older one, never a newer one (versions
     * only grow), while the entry is on the device. One an edit overtook mid-download is still
     * stored, out of date, rather than leaving the article without a body: the background download
     * replaces it. A summary goes when the body it summarized is replaced by a different one.
     */
    private fun putBody(
        entryId: String,
        content: String,
        size: Long,
        searchText: String,
        version: Long,
        now: Long,
        fullContent: FullContentStatus,
    ) {
        if (bodyVersion(entryId) == null) return
        val stored = db.bodyQueries.stored(entryId).executeAsOneOrNull()
        if (stored != null && stored.body_version >= version) return
        if (db.bodyQueries.matches(entryId, content).executeAsOne() == 0L) {
            db.summaryQueries.deleteOutdated(entryId, version)
        }
        // INSERT OR REPLACE doesn't fire entry_body's delete trigger, so the text replaces the
        // old body's.
        db.bodyQueries.put(
            entryId,
            content,
            size,
            now,
            version,
            fullContent.shown.toLong(),
            fullContent.fetched?.toLong(),
            fullContent.error,
        )
        driver.indexBody(entryId, searchText)
    }

    /**
     * Makes the entry's body out of date, for one the server changed without saying (a fetch of its
     * full content); the version to download it at, or null when the entry isn't on the device.
     */
    fun outdateBody(entryId: String): Long? = db.transactionWithResult {
        db.entryQueries.bumpBodyVersion(entryId)
        bodyVersion(entryId)
    }

    /** The entry's body version, or null when it isn't on the device. */
    fun bodyVersion(entryId: String): Long? =
        db.entryQueries.bodyVersion(entryId).executeAsOneOrNull()

    /**
     * Entries needing a body that [the budget][trimBodies] has room for, at most [limit], most
     * important first, with the body version to download them at. Their own sizes aren't known yet,
     * so near the budget a batch can overshoot it, and the trim after it evicts the overshoot
     * (once: those then rank below a full budget).
     */
    fun missingBodies(limit: Long, budget: Long, now: Long): Map<String, Long> {
        val openedSince = now - RECENTLY_OPENED_MILLIS
        val stored = rankedBodies(openedSince)
        var next = 0
        var above = 0L
        return buildMap {
            for (entry in
                db.entryQueries.selectMissingContent(openedSince, limit).executeAsList()) {
                val rank = entry.rank()
                while (next < stored.size && stored[next].rank < rank) above += stored[next++].size
                // Starred bodies are never evicted ([trimBodies]), and come first.
                if (above >= budget && !rank.starred) break
                put(entry.id, entry.body_version)
            }
        }
    }

    /** Entries whose body an edit made out of date, with the body version to download them at. */
    fun outdatedBodies(limit: Long): Map<String, Long> =
        db.entryQueries.selectOutdatedBodies(limit).executeAsList().associate {
            it.id to it.body_version
        }

    fun hasBody(entryId: String): Boolean = db.bodyQueries.exists(entryId).executeAsOne() > 0

    /**
     * Applies retention. A listing of the window ([SyncEngine.listWindow]) holds only as far as
     * this keeps: it records the window it applied as the one listed, and an unfinished listing's
     * cursor is past entries it may drop, so it goes.
     */
    fun evict(policy: RetentionPolicy, now: Long) {
        db.transaction {
            store.windowListedDays?.let { store.windowListedDays = minOf(it, policy.windowDays) }
            store.windowListCursor = null
            db.entryQueries.evictOutsideWindow(now - policy.windowMillis)
            db.entryQueries.evictBeyondCount(policy.maxReadEntries.toLong())
            db.subscriptionEntryQueries.pruneOrphans()
            db.bodyQueries.pruneOrphans()
            db.summaryQueries.pruneOrphans()
            db.readingPositionQueries.pruneOrphans()
        }
        trimBodies(policy.contentBudgetBytes, now)
    }

    /**
     * Holds the bodies to the content budget. Most important first ([BodyRank]), a body is kept
     * while the ones before it take less than [budget], so the one reaching it stays too; starred
     * articles' bodies always do. [missingBodies] downloads by the same rule, so an evicted body
     * isn't downloaded again until it would be kept. Ranked before writing, and a transaction per
     * body (see [storeBodies]).
     */
    fun trimBodies(budget: Long, now: Long) {
        var above = 0L
        val evicted =
            rankedBodies(now - RECENTLY_OPENED_MILLIS).filter { body ->
                (above >= budget && !body.rank.starred).also { above += body.size }
            }
        evicted.forEach { db.transaction { db.bodyQueries.deleteForEntry(it.rank.entryId) } }
    }

    private fun rankedBodies(openedSince: Long): List<RankedBody> =
        db.bodyQueries
            .ranked(openedSince)
            .executeAsList()
            .map { RankedBody(it.rank(), it.size) }
            .sortedBy { it.rank }

    /** Keeps a summary the user asked for, if its entry is still at [bodyVersion]. */
    fun storeSummary(entryId: String, html: String, bodyVersion: Long) =
        db.summaryQueries.putIfCurrent(entryId, html, bodyVersion)
}

/**
 * What a downloaded body says about full content ([FullEntry.showsFullContent]); [fetched] is null
 * when unknown.
 */
private class FullContentStatus(val shown: Boolean, val fetched: Boolean?, val error: String?) {
    companion object {
        val UNKNOWN = FullContentStatus(shown = false, fetched = null, error = null)
    }
}

private const val RECENTLY_OPENED_MILLIS = 24L * 60 * 60 * 1000

/**
 * How much an entry's body matters to the content budget, most first (selectMissingContent sorts
 * the same way): [starred]; then ones [opened] in the last day, as opening one can mark it read and
 * it may still be on screen; unread before read; newest first.
 */
internal data class BodyRank(
    val starred: Boolean,
    val opened: Boolean,
    val read: Boolean,
    val sortAt: Long,
    val entryId: String,
) : Comparable<BodyRank> {
    override fun compareTo(other: BodyRank): Int =
        compareValuesBy(
            other,
            this,
            { it.starred },
            { it.opened },
            { !it.read },
            { it.sortAt },
            { it.entryId },
        )
}

internal fun SelectMissingContent.rank() =
    BodyRank(effective_starred == 1L, opened == 1L, effective_read == 1L, sort_at, id)

internal fun Ranked.rank() =
    BodyRank(effective_starred == 1L, opened == 1L, effective_read == 1L, sort_at, entry_id)

private class RankedBody(val rank: BodyRank, val size: Long)

/**
 * Each entry's memberships the events report (the server's, as of the page), with their positions
 * when the event has them.
 */
private fun List<SyncEvent>.reportedMemberships():
    Map<String, Pair<List<String>, Map<String, Double>?>> = buildMap {
    for (event in this@reportedMemberships) {
        when (event) {
            is SyncEvent.NewEntry -> put(event.entryId, event.subscriptionIds to null)
            is SyncEvent.EntryStateChanged ->
                put(event.entryId, event.subscriptionIds to event.rankings?.positions)
            else -> {}
        }
    }
}
