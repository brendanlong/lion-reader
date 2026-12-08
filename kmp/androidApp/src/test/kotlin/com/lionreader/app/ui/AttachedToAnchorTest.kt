package com.lionreader.app.ui

import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import org.junit.Assert.assertEquals
import org.junit.Test

class AttachedToAnchorTest {
    private val window = IntSize(1000, 2000)
    private val menu = IntSize(400, 250)

    private fun position(anchor: IntRect, direction: LayoutDirection = LayoutDirection.Ltr) =
        AttachedToAnchor.calculatePosition(anchor, window, direction, menu)

    @Test
    fun aBottomBarsMenuSitsOnTopOfItsButton() {
        val button = IntRect(left = 300, top = 1850, right = 430, bottom = 1980)

        assertEquals(IntOffset(300, button.top - menu.height), position(button))
    }

    @Test
    fun aTopBarsMenuHangsFromItsButton() {
        val button = IntRect(left = 300, top = 20, right = 430, bottom = 150)

        assertEquals(IntOffset(300, button.bottom), position(button))
    }

    @Test
    fun itStaysInsideTheWindow() {
        val button = IntRect(left = 850, top = 1850, right = 980, bottom = 1980)

        assertEquals(window.width - menu.width, position(button).x)
    }

    @Test
    fun aMenuTooTallForEitherSideStaysInsideTheWindow() {
        val short = IntSize(1000, 300)
        val button = IntRect(left = 300, top = 20, right = 430, bottom = 150)

        val y = AttachedToAnchor.calculatePosition(button, short, LayoutDirection.Ltr, menu).y

        assertEquals(short.height - menu.height, y)
    }

    @Test
    fun rightToLeftItLinesUpWithTheButtonsRightEdge() {
        val button = IntRect(left = 500, top = 1850, right = 630, bottom = 1980)

        assertEquals(button.right - menu.width, position(button, LayoutDirection.Rtl).x)
    }
}
