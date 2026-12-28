package com.lionreader.shared.data

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.plus
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** How long the reader stays at a position before it's saved. */
const val READING_POSITION_SAVE_DELAY_MILLIS = 3_000L

/**
 * Saves the reader's position in each article ([save], i.e. [Reader.saveReadingPosition]) once it
 * has stayed put for [delayMillis]: scrolling passes through many positions, and each one saved is
 * sent to the server. Each is saved with when the reader got there ([now] when [moved] is called),
 * which decides it against their positions on other devices. [flush] saves an article's at once
 * (leaving it), [flushAll] every article's (the app going to the background). The work runs in
 * [scope], which outlives the screen reporting the moves, so leaving an article doesn't lose its
 * last position.
 */
class ReadingPositionSaver(
    scope: CoroutineScope,
    dispatcher: CoroutineDispatcher,
    private val now: () -> Long,
    private val save: suspend (entryId: String, position: ReadingPosition, at: Long) -> Unit,
    private val delayMillis: Long = READING_POSITION_SAVE_DELAY_MILLIS,
) {
    // One at a time, in the order called: the state needs no lock, and saves start in order.
    private val scope = scope + dispatcher.limitedParallelism(1)
    private val pending = mutableMapOf<String, Pending>()
    // A save suspends (it's database work); the next one waits for it, so they land in order.
    private val saving = Mutex()

    private class Pending(val position: ReadingPosition, val at: Long, val timer: Job)

    fun moved(entryId: String, position: ReadingPosition) {
        val at = now()
        scope.launch {
            pending.remove(entryId)?.timer?.cancel()
            val timer = scope.launch {
                delay(delayMillis)
                saveNow(entryId)
            }
            pending[entryId] = Pending(position, at, timer)
        }
    }

    fun flush(entryId: String) {
        scope.launch {
            pending[entryId]?.timer?.cancel()
            saveNow(entryId)
        }
    }

    fun flushAll() {
        scope.launch {
            for (entryId in pending.keys.toList()) {
                pending[entryId]?.timer?.cancel()
                saveNow(entryId)
            }
        }
    }

    private suspend fun saveNow(entryId: String) {
        val position = pending.remove(entryId) ?: return
        saving.withLock { save(entryId, position.position, position.at) }
    }
}
