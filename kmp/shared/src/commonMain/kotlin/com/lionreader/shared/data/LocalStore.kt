package com.lionreader.shared.data

import com.lionreader.shared.api.ApiJson
import com.lionreader.shared.api.EntryListItem
import com.lionreader.shared.api.Rankings
import com.lionreader.shared.api.SAVED_TYPE
import com.lionreader.shared.api.Subscription
import com.lionreader.shared.api.SyncCursors
import com.lionreader.shared.api.Tag
import com.lionreader.shared.api.TagRef
import com.lionreader.shared.db.LionReaderDatabase

private const val CURSORS_KEY = "sync_cursors"
private const val BOOTSTRAP_CURSORS_KEY = "bootstrap_cursors"
private const val CATCH_UP_START_KEY = "catch_up_start"
private const val RECENTLY_READ_KEY = "recently_read_seen"
private const val COLLECTIONS_LISTED_KEY = "collections_listed"
private const val SCORES_LISTED_KEY = "scores_listed"
private const val SAVED_SERVER_ID_KEY = "saved_subscription_id"
private const val WINDOW_LISTED_DAYS_KEY = "window_listed_days"
private const val WINDOW_LIST_CURSOR_KEY = "window_list_cursor"
private const val STARRED_AND_SAVED_LISTED_KEY = "starred_and_saved_listed"

/**
 * The id the device keeps the user's Saved subscription under (in `subscription_entry`), whatever
 * its server id, which it learns only from listing subscriptions: memberships synced under that id
 * before then move here ([LocalStore.learnSavedSubscription]).
 */
internal const val SAVED_SUBSCRIPTION_ID = "saved"

/** Row-level writes shared by [com.lionreader.shared.sync.SyncWriter]; no transactions here. */
internal class LocalStore(val db: LionReaderDatabase) {
    private val entries = db.entryQueries
    private val subs = db.subscriptionQueries
    private val meta = db.appMetadataQueries
    private val memberships = db.subscriptionEntryQueries

    var cursors: SyncCursors?
        get() = readCursors(CURSORS_KEY)
        set(value) = writeCursors(CURSORS_KEY, value)

    /** Start cursors of a bootstrap still in progress. */
    var bootstrapCursors: SyncCursors?
        get() = readCursors(BOOTSTRAP_CURSORS_KEY)
        set(value) = writeCursors(BOOTSTRAP_CURSORS_KEY, value)

    /**
     * The newest read time in the server's Recently Read when the device last fetched it (see
     * SyncEngine.refreshRecentlyRead); null before the first fetch.
     */
    var recentlyReadSeen: Long?
        get() = meta.selectValue(RECENTLY_READ_KEY).executeAsOneOrNull()?.toLong()
        set(value) {
            if (value != null) meta.upsert(RECENTLY_READ_KEY, "$value")
            else meta.delete(RECENTLY_READ_KEY)
        }

    /**
     * How many days back the device last listed the window's entries (SyncEngine.listWindow); null
     * before it has finished a listing.
     */
    var windowListedDays: Int?
        get() = meta.selectValue(WINDOW_LISTED_DAYS_KEY).executeAsOneOrNull()?.toInt()
        set(value) {
            if (value != null) meta.upsert(WINDOW_LISTED_DAYS_KEY, "$value")
            else meta.delete(WINDOW_LISTED_DAYS_KEY)
        }

    /** Where an unfinished listing goes on from; null to start from the newest. */
    var windowListCursor: String?
        get() = meta.selectValue(WINDOW_LIST_CURSOR_KEY).executeAsOneOrNull()
        set(value) {
            if (value != null) meta.upsert(WINDOW_LIST_CURSOR_KEY, value)
            else meta.delete(WINDOW_LIST_CURSOR_KEY)
        }

    /** Whether every starred and Saved entry has been listed since the database was cleared. */
    var starredAndSavedListed: Boolean
        get() = meta.selectValue(STARRED_AND_SAVED_LISTED_KEY).executeAsOneOrNull() != null
        set(value) {
            if (value) meta.upsert(STARRED_AND_SAVED_LISTED_KEY, "1")
            else meta.delete(STARRED_AND_SAVED_LISTED_KEY)
        }

    /** Whether every collection's articles have been listed since the database was cleared. */
    var collectionsListed: Boolean
        get() = meta.selectValue(COLLECTIONS_LISTED_KEY).executeAsOneOrNull() != null
        set(value) {
            if (value) meta.upsert(COLLECTIONS_LISTED_KEY, "1")
            else meta.delete(COLLECTIONS_LISTED_KEY)
        }

    /**
     * Whether the device has every score of its entries: set by a bootstrap (its entries come with
     * theirs) or by listing the scored ones, for a database older than scores (10.sqm).
     */
    var scoresListed: Boolean
        get() = meta.selectValue(SCORES_LISTED_KEY).executeAsOneOrNull() != null
        set(value) {
            if (value) meta.upsert(SCORES_LISTED_KEY, "1") else meta.delete(SCORES_LISTED_KEY)
        }

    /** The server's id for the Saved subscription, once known ([learnSavedSubscription]). */
    val savedServerId: String?
        get() = meta.selectValue(SAVED_SERVER_ID_KEY).executeAsOneOrNull()

    /** The cursors a catch-up still in progress (more pages follow) started from. */
    var catchUpStart: SyncCursors?
        get() = readCursors(CATCH_UP_START_KEY)
        set(value) = writeCursors(CATCH_UP_START_KEY, value)

    private fun readCursors(key: String): SyncCursors? =
        meta.selectValue(key).executeAsOneOrNull()?.let {
            ApiJson.decodeFromString(SyncCursors.serializer(), it)
        }

    private fun writeCursors(key: String, value: SyncCursors?) {
        if (value == null) {
            meta.delete(key)
        } else {
            meta.upsert(key, ApiJson.encodeToString(SyncCursors.serializer(), value))
        }
    }

    fun upsertEntry(
        id: String,
        subscriptionId: String?,
        type: String,
        url: String?,
        title: String?,
        author: String?,
        summary: String?,
        siteName: String?,
        feedTitle: String?,
        publishedAt: String?,
        fetchedAt: String,
        read: Boolean,
        starred: Boolean,
        /**
         * Null if read state never changed (the server never clears it, so a stored time stays).
         */
        readChangedAt: String?,
        starredChangedAt: String?,
        /** The entry's memberships. */
        subscriptionIds: List<String>,
        /** Null when the server didn't say (one a release behind): the stored ones stay. */
        rankings: Rankings?,
    ) {
        val published = publishedAt?.let(::parseMillis)
        val fetched = parseMillis(fetchedAt)
        entries.insertIgnore(
            id,
            type,
            fetched,
            published ?: fetched,
            read.toLong(),
            starred.toLong(),
        )
        entries.updateAll(
            subscription_id = subscriptionId,
            type = type,
            url = url,
            title = title,
            author = author,
            summary = summary,
            site_name = siteName,
            feed_title = feedTitle,
            published_at = published,
            fetched_at = fetched,
            sort_at = published ?: fetched,
            id = id,
        )
        applyServerState(id, read, starred, readChangedAt, starredChangedAt)
        setMemberships(id, subscriptionIds, rankings?.positions)
        if (rankings != null) entries.updateScore(rankings.score, id)
    }

    fun upsertEntry(item: EntryListItem) =
        upsertEntry(
            item.id,
            item.subscriptionId,
            item.type,
            item.url,
            item.title,
            item.author,
            item.summary,
            item.siteName,
            item.feedTitle,
            item.publishedAt,
            item.fetchedAt,
            item.read,
            item.starred,
            item.readChangedAt,
            item.starredChangedAt,
            item.subscriptionIds,
            item.rankings,
        )

    /** The server's read and starred state, each if no older than the device's (see Entry.sq). */
    fun applyServerState(
        id: String,
        read: Boolean,
        starred: Boolean,
        readChangedAt: String?,
        starredChangedAt: String?,
    ) =
        entries.applyServerState(
            read = read.toLong(),
            readChangedAt = readChangedAt?.let(::parseMillis),
            starred = starred.toLong(),
            starredChangedAt = starredChangedAt?.let(::parseMillis),
            id = id,
        )

    fun entryExists(id: String): Boolean = entries.exists(id).executeAsOne() > 0

    fun deleteEntry(id: String) {
        entries.deleteById(id)
        memberships.deleteForEntry(id)
        db.bodyQueries.deleteForEntry(id)
        db.summaryQueries.deleteForEntry(id)
        db.outboxQueries.deleteStatesForEntry(id)
        db.readingPositionQueries.deleteForEntry(id)
    }

    /**
     * Saved is never stored as a subscription: it's a list of its own, in no tag. A change to full
     * content outdates the bodies of the subscription's entries, as the server picks the body by
     * it; learning the setting for the first time doesn't, as they were downloaded by it.
     */
    fun upsertSubscription(subscription: Subscription) {
        val id = subscription.id
        if (subscription.type == SAVED_TYPE) learnSavedSubscription(id)
        if (localSubscriptionId(id) == SAVED_SUBSCRIPTION_ID) return
        val fullContent = subscription.fetchFullContent.toLong()
        val before = subs.fetchFullContent(id).executeAsOneOrNull()?.fetch_full_content
        subs.upsertSubscription(
            id,
            subscription.title,
            subscription.url,
            subscription.originalTitle,
            subscription.type,
            fullContent,
        )
        if (before != null && before != fullContent) entries.bumpBodyVersionsForSubscription(id)
        setSubscriptionTags(id, subscription.tags)
    }

    private fun setSubscriptionTags(subscriptionId: String, tags: List<TagRef>) {
        subs.clearSubscriptionTags(subscriptionId)
        for (tag in tags) {
            upsertTag(tag)
            subs.addSubscriptionTag(subscriptionId, tag.id)
        }
    }

    fun deleteSubscription(serverId: String) {
        val id = localSubscriptionId(serverId)
        subs.deleteSubscription(id)
        subs.clearSubscriptionTags(id)
        entries.deleteUnstarredOnlyIn(id)
        memberships.deleteForSubscription(id)
        memberships.pruneOrphans()
        db.bodyQueries.pruneOrphans()
        db.summaryQueries.pruneOrphans()
    }

    /**
     * Replaces an entry's memberships with the server's [subscriptionIds], and their positions with
     * [positions] (by server subscription id; null when the server didn't say, keeping those of the
     * memberships it still has).
     */
    fun setMemberships(
        entryId: String,
        subscriptionIds: List<String>,
        positions: Map<String, Double>?,
    ) {
        val savedId = savedServerId
        val local = subscriptionIds.associateWith {
            if (it == savedId) SAVED_SUBSCRIPTION_ID else it
        }
        memberships.deleteForEntryExcept(entryId, local.values)
        for ((serverId, id) in local) {
            memberships.insertIgnore(id, entryId)
            if (positions != null) memberships.setPosition(positions[serverId], id, entryId)
        }
    }

    /**
     * Records the Saved subscription's server id, moving memberships stored under it (before it was
     * known) to [SAVED_SUBSCRIPTION_ID].
     */
    fun learnSavedSubscription(serverId: String) {
        if (serverId == savedServerId) return
        meta.upsert(SAVED_SERVER_ID_KEY, serverId)
        memberships.moveSubscription(to = SAVED_SUBSCRIPTION_ID, from = serverId)
        subs.deleteSubscription(serverId)
        subs.clearSubscriptionTags(serverId)
    }

    private fun localSubscriptionId(serverId: String): String =
        if (serverId == savedServerId) SAVED_SUBSCRIPTION_ID else serverId

    fun upsertTag(tag: TagRef) {
        subs.insertTagIgnore(tag.id, tag.name, tag.color)
        subs.updateTag(tag.name, tag.color, tag.id)
    }

    fun upsertTag(tag: Tag) = upsertTag(TagRef(tag.id, tag.name, tag.color))

    fun deleteTag(id: String) {
        subs.deleteTag(id)
        subs.deleteTagLinks(id)
    }

    /** Forgets everything synced, keeping unsent changes (a resync). */
    fun clearSynced() {
        entries.deleteAll()
        db.bodyQueries.deleteAll()
        db.summaryQueries.deleteAll()
        subs.deleteAllSubscriptions()
        subs.deleteAllTags()
        subs.deleteAllSubscriptionTags()
        memberships.deleteAll()
        meta.deleteAll()
    }
}

internal fun Boolean.toLong(): Long = if (this) 1L else 0L
