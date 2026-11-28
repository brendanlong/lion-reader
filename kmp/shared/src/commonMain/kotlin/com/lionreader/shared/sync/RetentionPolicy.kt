package com.lionreader.shared.sync

/**
 * How much the offline store keeps. Starred and saved entries, and ones with unsent changes, are
 * always kept, and an entry whose read state changed within the window counts as in it however old
 * it is (Recently Read).
 */
data class RetentionPolicy(
    /** Entries older than this (by publish time) are dropped. */
    val windowDays: Int = 30,
    /** At most this many read entries are kept, newest first. */
    val maxReadEntries: Int = 2000,
    /**
     * How much article bodies may take, the most important kept (`SyncWriter.trimBodies`). Starred
     * articles' bodies are always downloaded and kept, even past it; they take its room first,
     * leaving the rest for other articles.
     */
    val contentBudgetBytes: Long = megabytes(DEFAULT_CONTENT_BUDGET_MEGABYTES),
    /** Caps each list the first download pulls (all, starred, saved). */
    val bootstrapMaxEntries: Int = 1000,
) {
    val windowMillis: Long
        get() = windowDays * 24L * 60 * 60 * 1000
}

/**
 * A day or megabyte count meaning "no limit": large enough that nothing reaches it, and small
 * enough that the policy's arithmetic in milliseconds and bytes can't overflow.
 */
const val NO_LIMIT = Int.MAX_VALUE

const val DEFAULT_CONTENT_BUDGET_MEGABYTES = NO_LIMIT

fun megabytes(count: Int): Long = count * 1024L * 1024
