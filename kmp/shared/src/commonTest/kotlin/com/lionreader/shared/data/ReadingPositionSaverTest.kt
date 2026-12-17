package com.lionreader.shared.data

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class ReadingPositionSaverTest {
    private val saved = mutableListOf<Pair<String, ReadingPosition>>()

    private fun TestScope.saver() =
        ReadingPositionSaver(
            backgroundScope,
            StandardTestDispatcher(testScheduler),
            { id, p ->
                saved += id to p
            },
        )

    private fun at(element: Int) = ReadingPosition(element, "Element $element")

    @Test
    fun aPositionIsSavedOnceTheReaderStaysThere() = runTest {
        val saver = saver()
        saver.moved("a", at(1))
        advanceTimeBy(READING_POSITION_SAVE_DELAY_MILLIS - 1)
        saver.moved("a", at(2))
        advanceTimeBy(READING_POSITION_SAVE_DELAY_MILLIS - 1)
        runCurrent()
        assertEquals(emptyList(), saved)

        advanceTimeBy(2)
        assertEquals(listOf("a" to at(2)), saved)
    }

    @Test
    fun leavingAnArticleSavesItsPositionAtOnceAndOnlyOnce() = runTest {
        val saver = saver()
        saver.moved("a", at(1))
        saver.moved("b", at(5))
        saver.flush("a")
        runCurrent()
        assertEquals(listOf("a" to at(1)), saved)

        advanceTimeBy(READING_POSITION_SAVE_DELAY_MILLIS * 2)
        assertEquals(listOf("a" to at(1), "b" to at(5)), saved)
        // Nothing left to save.
        saver.flush("a")
        runCurrent()
        assertEquals(2, saved.size)
    }

    @Test
    fun goingToTheBackgroundSavesEveryArticlesPosition() = runTest {
        val saver = saver()
        saver.moved("a", at(1))
        saver.moved("b", at(5))
        saver.flushAll()
        runCurrent()

        assertEquals(setOf("a" to at(1), "b" to at(5)), saved.toSet())
        advanceTimeBy(READING_POSITION_SAVE_DELAY_MILLIS * 2)
        assertEquals(2, saved.size)
    }
}
