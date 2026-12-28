package com.lionreader.shared.sync

import app.cash.sqldelight.db.SqlDriver
import com.lionreader.shared.api.ApiException
import com.lionreader.shared.api.ApiFailure
import com.lionreader.shared.api.COLLECTION_TYPE
import com.lionreader.shared.api.FullEntry
import com.lionreader.shared.api.LionReaderApi
import com.lionreader.shared.api.ListFilter
import com.lionreader.shared.api.MarkReadRequest
import com.lionreader.shared.api.ServerLimits
import com.lionreader.shared.api.SetReadingPositionRequest
import com.lionreader.shared.api.SetStarredRequest
import com.lionreader.shared.api.StateChange
import com.lionreader.shared.api.Subscription
import com.lionreader.shared.api.SyncChanges
import com.lionreader.shared.api.SyncCursors
import com.lionreader.shared.api.SyncEvent
import com.lionreader.shared.api.failure
import com.lionreader.shared.api.parseSyncEvent
import com.lionreader.shared.data.formatMillis
import com.lionreader.shared.data.parseMillis
import com.lionreader.shared.db.LionReaderDatabase
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal const val CONTENT_BATCH = 50
private const val RECENTLY_READ_REFRESH = 20

/**
 * Keeps the local store in step with the server: sends the outbox (with reading positions), pulls
 * changes (or the initial window), downloads bodies, and applies retention.
 *
 * Every step fetches first and then commits through [SyncWriter], which can't reach the network. So
 * every step is safe to interrupt and repeat: cursors advance only with the data they cover, outbox
 * rows are removed only once the server has accepted them, and replaying a change is harmless
 * because the server resolves read/star conflicts by change time.
 */
class SyncEngine(
    private val api: LionReaderApi,
    driver: SqlDriver,
    private val now: () -> Long,
    private val policy: suspend () -> RetentionPolicy,
) {
    private val writer = SyncWriter(driver)
    private val outboxQueries = LionReaderDatabase(driver).outboxQueries
    private val positionQueries = LionReaderDatabase(driver).readingPositionQueries

    /** Serializes syncs and pulls: everything that reads or writes the cursors. */
    private val mutex = Mutex()

    /**
     * Serializes sends, so a change isn't sent twice at once. Sends run outside [mutex], so the
     * user's changes go out while a long sync lists: what a send commits and what a sync writes are
     * each the server's state as of some moment, merged by change time
     * ([LocalStore.applyServerState][com.lionreader.shared.data.LocalStore.applyServerState]), so
     * neither undoes the other whichever lands first.
     */
    private val sendMutex = Mutex()

    /**
     * Serializes the background body downloads, which run outside [mutex] so a long download never
     * holds up a refresh or a flush. Downloads only write bodies (with their search text, and
     * dropping the summaries of bodies they replace), guarded by body version (see
     * [SyncWriter.storeBodies]), and evict them by the budget's rule ([SyncWriter.trimBodies]),
     * which the sync's eviction shares, so they can't race the sync or each other into a wrong
     * state: at worst a body is evicted just as its entry is starred or opened, and is fetched
     * again.
     */
    private val contentMutex = Mutex()

    /** Unknown subscription ids subscriptions were listed again for (see `fetchPage`). */
    private var listedForUnknown = emptySet<String>()

    /**
     * A full sync: send, pull, then (if [downloadContent]) article bodies. Throws on network/server
     * failure (a failed send only once the rest is done); retry later.
     */
    suspend fun sync(downloadContent: Boolean = true) {
        val flushFailure = mutex.withLock {
            sendMutex
                .withLock { tryFlush() }
                .also {
                    if (writer.cursors == null) {
                        bootstrap()
                    } else {
                        if (!writer.collectionsListed) listCollections(listSubscriptions())
                        if (!writer.scoresListed) listScores()
                        if (!writer.starredAndSavedListed) listStarredAndSaved()
                    }
                    pull()
                    listWindow()
                    refreshRecentlyRead(policy())
                    writer.evict(policy(), now())
                }
        }
        if (downloadContent) contentMutex.withLock { downloadContent() }
        flushFailure?.let { throw it }
    }

    /**
     * Sends unsent changes (quick, after the user acts) without waiting for a sync under way, then
     * pulls what changed elsewhere meanwhile, after that sync (it may have pulled before the send).
     * Throws if either fails, pulling even when the send did.
     */
    suspend fun flushOutbox() {
        val flushFailure = sendMutex.withLock { tryFlush() }
        mutex.withLock { pull() }
        flushFailure?.let { throw it }
    }

    /**
     * Downloads one entry's body now (opening an entry the sync hasn't reached); whether the entry
     * now has one. Not behind [contentMutex]: the user is waiting, and a background download can
     * take minutes.
     */
    suspend fun ensureContent(entryId: String): Boolean {
        if (writer.hasBody(entryId)) return true
        val version = writer.bodyVersion(entryId) ?: return false
        fetchBodies(mapOf(entryId to version))
        return writer.hasBody(entryId)
    }

    /** Whether the server can summarize for this user (it has an AI provider to use). */
    suspend fun summariesAvailable(): Boolean = api.summarizationAvailable()

    /**
     * Gets the entry's AI summary from the server (which caches it) and keeps it on the device.
     * Throws on network/server failure, and when the server has nothing to show.
     */
    suspend fun summarize(entryId: String) {
        val version = writer.bodyVersion(entryId) ?: return
        val summary = api.summarize(entryId)
        check(summary.isNotBlank()) { "Empty summary" }
        writer.storeSummary(entryId, summary, version)
    }

    /**
     * Turns full content on or off for the subscription, then brings [entryId]'s body as it now
     * shows ([ensureFullContent] when on; the rest of the subscription's bodies wait for the
     * background download). Throws on network/server failure, and [FullContentFetchFailed] when the
     * article couldn't be fetched.
     */
    suspend fun setFullContent(entryId: String, subscriptionId: String, enabled: Boolean) {
        // Under the lock, so a change made elsewhere after this one, which a sync may be pulling
        // meanwhile, isn't overwritten by this answer.
        mutex.withLock { writer.saveSubscription(api.setFullContent(subscriptionId, enabled)) }
        if (enabled) ensureFullContent(entryId) else refreshBody(entryId)
    }

    /**
     * Has the server fetch the entry's article (it answers with the stored one if it has it: the
     * device's copy of the entry can be out of date), and keeps the body it now shows. Throws on
     * network/server failure, and [FullContentFetchFailed] when the article couldn't be fetched.
     */
    suspend fun ensureFullContent(entryId: String) {
        val asked = writer.bodyVersion(entryId)
        val result = api.fetchFullContent(entryId)
        // A failure is kept too: the body says so.
        val entry = result.entry
        if (entry != null && asked != null) storeBody(entry, asked) else refreshBody(entryId)
        if (!result.success) throw FullContentFetchFailed(result.error)
    }

    private suspend fun refreshBody(entryId: String) {
        val version = mutex.withLock { writer.outdateBody(entryId) } ?: return
        fetchBodies(mapOf(entryId to version))
    }

    /**
     * Keeps a body the server answered with, in place of the one on the device, if the entry hasn't
     * changed since [asked] (its body version when asking): otherwise the answer may predate the
     * change, so the body is downloaded as it now is.
     */
    private suspend fun storeBody(entry: FullEntry, asked: Long) {
        val version = mutex.withLock {
            if (writer.bodyVersion(entry.id) == asked) writer.outdateBody(entry.id) else null
        }
        if (version == null) return refreshBody(entry.id)
        writer.storeBodies(listOf(entry), emptyList(), mapOf(entry.id to version), now())
    }

    /**
     * Gets the user's position in [entryId] from the server (it isn't in `sync.changes`), keeping
     * it if it's newer than the device's. Throws on network/server failure.
     */
    suspend fun refreshReadingPosition(entryId: String) {
        api.readingPosition(entryId)?.let { writer.mergeServerPosition(entryId, it) }
    }

    // ---- Outbox ----------------------------------------------------------

    /**
     * [flush]'s failure, returned rather than thrown: changes that can't be sent yet mustn't stop
     * the device from receiving everyone else's.
     */
    private suspend fun tryFlush(): Exception? =
        try {
            flush()
            null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            e
        }

    private suspend fun flush() {
        val ops = outboxQueries.selectStates().executeAsList()
        for ((key, group) in ops.groupBy { it.field_ to (it.value_ == 1L) }) {
            val (field, value) = key
            for (batch in group.chunked(ServerLimits.STATE_WRITE_ENTRIES)) {
                val changes = batch.map { StateChange(it.entry_id, formatMillis(it.changed_at)) }
                val response = sendOrReject {
                    if (field == "read") {
                        api.markRead(MarkReadRequest(changes, value, formatMillis(now())))
                    } else {
                        api.setStarred(SetStarredRequest(changes, value, formatMillis(now())))
                    }
                }
                writer.commitSent(batch, response)
            }
        }
        for (position in positionQueries.selectUnsent().executeAsList()) {
            val request =
                SetReadingPositionRequest(
                    position.element.toInt(),
                    position.fingerprint,
                    changedAt = formatMillis(position.updated_at),
                    clientSentAt = formatMillis(now()),
                )
            val stored = sendOrReject { api.setReadingPosition(position.entry_id, request) }
            writer.commitSentPosition(position, stored)
        }
    }

    /**
     * Runs one outbox request: its result, or null when the request itself can never succeed
     * ([ApiFailure.Invalid]), so it's dropped. Anything else throws, keeping the change for the
     * next flush: a refusal (401, 403…) isn't shown to be about the change, and the change is the
     * user's.
     */
    private suspend fun <T> sendOrReject(request: suspend () -> T): T? =
        try {
            request()
        } catch (e: ApiException) {
            if (e.failure() is ApiFailure.Invalid) null else throw e
        }

    // ---- Pull ------------------------------------------------------------

    /**
     * The first download, saved page by page so the lists fill in while older entries are still
     * arriving: the window newest first, then collections, then every starred and Saved entry
     * (retention keeps those whatever their age). Its start cursors are kept until it finishes, so
     * an interrupted bootstrap resumes (re-listing the pages, which is idempotent) instead of
     * starting over.
     */
    private suspend fun bootstrap() {
        // Cursors first: anything that changes during the download is replayed
        // by the next pull, which is harmless.
        val start =
            writer.bootstrapCursors ?: api.syncChanges(null).cursors.also(writer::startBootstrap)

        val subscriptions = listSubscriptions()
        writer.saveTags(api.listTags())
        listWindow()
        listCollections(subscriptions)
        listStarredAndSaved()

        writer.finishBootstrap(start)
    }

    /**
     * Every starred and Saved entry, which retention keeps whatever their age. Done once per
     * database (a bootstrap, or the first sync of one whose bootstrap listed only some); after that
     * pulls bring each change.
     */
    private suspend fun listStarredAndSaved() {
        for (filter in listOf(ListFilter.STARRED, ListFilter.SAVED)) {
            var cursor: String? = null
            do {
                val page = api.listEntries(filter, cursor)
                writer.saveEntries(page.items)
                cursor = page.nextCursor
            } while (cursor != null)
        }
        writer.finishStarredAndSaved()
    }

    /**
     * Lists the window's entries, newest first: the first time, and again when the window grows
     * (pulls bring new entries; retention keeps dropping the oldest, so a longer window lists from
     * the top rather than from where the last listing stopped). Each page saves its cursor, so an
     * interrupted listing resumes, and reads the window again, so one the user shortens meanwhile
     * stops sooner. Recently Read is fetched back to the window's start too, for older entries read
     * within it. Retention then drops read ones past its count.
     */
    private suspend fun listWindow() {
        var policy = policy()
        val listedDays = writer.windowListedDays
        if (listedDays != null && policy.windowDays <= listedDays) return
        writer.refetchRecentlyRead()
        var cursor = writer.windowListCursor
        var startedOver = false
        while (true) {
            val page =
                try {
                    api.listEntries(ListFilter.ALL, cursor)
                } catch (e: ApiException) {
                    // A cursor kept from an older app or server it may not understand: start over.
                    if (cursor == null || startedOver || e.failure() !is ApiFailure.Invalid) throw e
                    startedOver = true
                    cursor = null
                    writer.saveWindowPage(emptyList(), null)
                    continue
                }
            cursor = page.nextCursor
            writer.saveWindowPage(page.items, cursor)
            policy = policy()
            val windowStart = now() - policy.windowMillis
            val pastWindow =
                page.items.lastOrNull()?.let {
                    parseMillis(it.publishedAt ?: it.fetchedAt) < windowStart
                } == true
            if (cursor == null || pastWindow) break
        }
        writer.finishWindowListing(policy.windowDays)
    }

    private suspend fun listSubscriptions(): List<Subscription> {
        val all = mutableListOf<Subscription>()
        var cursor: String? = null
        do {
            val page = api.listSubscriptions(cursor)
            writer.saveSubscriptions(page)
            all += page.items
            cursor = page.nextCursor
        } while (cursor != null)
        return all
    }

    /**
     * Every collection's articles, with their membership (retention then drops the ones past its
     * window, as for any list). Done once per database (a bootstrap, or the first sync of a
     * database that predates collections); after that `sync.changes` reports each change to an
     * entry's collections.
     */
    private suspend fun listCollections(subscriptions: List<Subscription>) {
        for (collection in subscriptions.filter { it.type == COLLECTION_TYPE }) {
            var cursor: String? = null
            do {
                val page = api.listEntries(ListFilter.ALL, cursor, collection.id)
                writer.saveCollectionPage(collection.id, page.items, first = cursor == null)
                cursor = page.nextCursor
            } while (cursor != null)
        }
        writer.finishCollections()
    }

    /**
     * The scores of the entries on the device, for a database older than scores (10.sqm); after
     * that `sync.changes` reports each change to one. Pages through the scored entries only: the
     * server lists them first. A server older than scores refuses the order on the first page
     * (400), and has none to list; a refusal after that fails the sync, to list them again.
     */
    private suspend fun listScores() {
        var cursor: String? = null
        do {
            val page =
                try {
                    api.listByScore(cursor)
                } catch (e: ApiException) {
                    if (cursor != null || e.failure() !is ApiFailure.Invalid) throw e
                    break
                }
            writer.saveScores(page.items)
            cursor = page.nextCursor
        } while (cursor != null && page.items.all { it.score != null })
        writer.finishScores()
    }

    /**
     * The server's Recently Read. The web marks an entry read again whenever it's opened, which
     * moves it there without counting as a change to sync (#1118), so every sync pages through it
     * until what it had seen last time; after a listing of the window ([listWindow]), back through
     * the window. Never more than retention keeps.
     */
    private suspend fun refreshRecentlyRead(policy: RetentionPolicy) {
        val windowStart = now() - policy.windowMillis
        val until = maxOf(writer.recentlyReadSeen ?: Long.MIN_VALUE, windowStart)
        var newest: Long? = null
        var fetched = 0
        var cursor: String? = null
        do {
            val limit = if (fetched == 0) RECENTLY_READ_REFRESH else ServerLimits.ENTRIES_PAGE_SIZE
            val page = api.listRecentlyRead(cursor, limit)
            val times = page.items.mapNotNull { it.readChangedAt?.let(::parseMillis) }
            writer.saveRecentlyRead(page.items, windowStart)
            newest = newest ?: times.firstOrNull()
            fetched += page.items.size
            cursor = page.nextCursor
        } while (
            cursor != null &&
                (times.lastOrNull() ?: until) > until &&
                fetched < policy.maxReadEntries
        )
        newest?.let { writer.recentlyReadSeen = it }
    }

    private suspend fun pull() {
        while (true) {
            val cursors = writer.cursors ?: return
            // Every page of a catch-up is sent where it started, which the
            // server classifies changes against: pages are ordered by an
            // entry's latest change, so against a later page's own cursor its
            // creation or an edit would go unreported (#1663).
            val start = writer.catchUpStart ?: cursors
            val changes = api.syncChanges(cursors, start)
            if (changes.resyncRequired) {
                writer.forgetCursors()
                bootstrap()
                continue
            }
            writer.commitPage(
                fetchPage(changes.events.mapNotNull(::parseSyncEvent), changes, start),
                now(),
            )
            if (!changes.hasMore) return
        }
    }

    /** Everything a page needs beyond its events, fetched before it commits. */
    private suspend fun fetchPage(
        events: List<SyncEvent>,
        changes: SyncChanges,
        start: SyncCursors,
    ): PulledPage {
        val mentioned = events.mapNotNull {
            when (it) {
                is SyncEvent.NewEntry -> it.entryId
                is SyncEvent.EntryUpdated -> it.entryId
                is SyncEvent.EntryStateChanged -> it.entryId
                else -> null
            }
        }
        // Spam comes without its data, so that clients leave it out as the
        // server's lists do: a new entry without it, or an unread one changed.
        // (So with "show spam" on, spam arrives with the first download but
        // not from later syncs: the events don't say the user wants it.)
        val spam =
            events
                .mapNotNull {
                    when {
                        it is SyncEvent.NewEntry && it.entry == null -> it.entryId
                        it is SyncEvent.EntryStateChanged && !it.read && it.entry == null ->
                            it.entryId
                        else -> null
                    }
                }
                .toSet()
        // A new-entry event with its data is complete for an entry
        // the device lacks. One it already has was listed by a bootstrap that
        // began before the entry was created, and may have been edited since
        // its body was downloaded (#1680), so it's fetched whole.
        val newIds = events.filterIsInstance<SyncEvent.NewEntry>().map { it.entryId }.toSet()
        val complete =
            events
                .filterIsInstance<SyncEvent.NewEntry>()
                .filter {
                    it.entry != null && !writer.entryExists(it.entryId)
                }
                .map { it.entryId }
        val ids =
            mentioned.distinct().filter {
                it !in spam && it !in complete && (it in newIds || !writer.entryExists(it))
            }
        val created = events.filterIsInstance<SyncEvent.SubscriptionCreated>()
        val withoutRow = events.any {
            (it is SyncEvent.SubscriptionCreated && it.row == null) ||
                (it is SyncEvent.SubscriptionUpdated && it.row == null)
        }
        if (withoutRow) listSubscriptions()
        val fetched = api.getEntries(ids)
        val resubscribed = created.flatMap {
            api.listEntries(ListFilter.ALL, null, it.subscriptionId).items
        }
        // A subscription the device doesn't know is the Saved subscription created since it last
        // listed them (by the first save): listing them again tells its id, so the page's saved
        // articles go into Saved. Once per unknown id ([listedForUnknown]): one that listing
        // doesn't explain (a race with a new subscription) mustn't cost a listing every page.
        if (writer.savedSubscriptionUnknown) {
            val memberships =
                events.flatMap {
                    when (it) {
                        is SyncEvent.NewEntry -> it.subscriptionIds
                        is SyncEvent.EntryStateChanged -> it.subscriptionIds
                        else -> emptyList()
                    }
                } +
                    fetched.flatMap { it.subscriptionIds } +
                    resubscribed.flatMap { it.subscriptionIds }
            val known = writer.subscriptionIds() + created.map { it.subscriptionId }
            val unknown = memberships.toSet() - known
            if ((unknown - listedForUnknown).isNotEmpty()) {
                listSubscriptions()
                listedForUnknown = listedForUnknown + unknown
            }
        }
        return PulledPage(
            events = events,
            deletedIds = changes.deletions.map { it.entryId },
            cursors = changes.cursors,
            hasMore = changes.hasMore,
            catchUpStart = start,
            fetchedEntries = fetched,
            resubscribedEntries = resubscribed,
        )
    }

    // ---- Bodies ----------------------------------------------------------

    private suspend fun downloadContent() {
        val budget = policy().contentBudgetBytes
        // An outdated body is replaced whatever the budget (it's already kept), and the trim
        // after it evicts what a longer one pushes out. The same ones again means edits are
        // arriving meanwhile: the next sync gets them.
        var refreshed: Set<String>? = null
        while (true) {
            val outdated = writer.outdatedBodies(CONTENT_BATCH.toLong())
            if (outdated.isEmpty() || outdated.keys == refreshed) break
            refreshed = outdated.keys
            fetchBodies(outdated)
            writer.trimBodies(budget, now())
        }
        // Past the budget, a body more important than ones stored takes their place.
        while (true) {
            val versions = writer.missingBodies(CONTENT_BATCH.toLong(), budget, now())
            if (versions.isEmpty()) return
            fetchBodies(versions)
            writer.trimBodies(budget, now())
        }
    }

    /** Downloads bodies for entries at the given body versions. */
    private suspend fun fetchBodies(versions: Map<String, Long>) {
        val fetched = api.getEntries(versions.keys.toList())
        val returned = fetched.map { it.id }.toSet()
        writer.storeBodies(
            fetched,
            versions.keys.filterNot { it in returned },
            versions,
            now(),
        )
    }
}

/** The server couldn't fetch the article; [message] is its reason, when it gave one. */
class FullContentFetchFailed(message: String?) : Exception(message)
