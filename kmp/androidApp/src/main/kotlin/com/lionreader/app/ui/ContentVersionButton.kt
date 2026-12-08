package com.lionreader.app.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import com.lionreader.app.R
import com.lionreader.shared.data.FullContent

/**
 * The article bar's picker for which version of the article shows, as on the web
 * (`ContentVersionButton.tsx`): the full article fetched from its page, or the feed's content. It
 * says which version is on screen ([showsFullContent]), not the subscription's setting, which a
 * change elsewhere can move ahead of the page. The exception is a failed fetch: full content was
 * asked for but the feed's shows, so it says Full content with an alert, and the menu says why.
 * [onSelect] is given whether full content was picked, including the version showing when the
 * setting says otherwise (so the choice sticks); picking full content again after a failed fetch
 * calls [onRetry]. [fetchingFull] is the version being fetched, null when none is.
 */
@Composable
internal fun ContentVersionButton(
    showsFullContent: Boolean,
    fullContent: FullContent,
    fetchingFull: Boolean?,
    onSelect: (full: Boolean) -> Unit,
    onRetry: () -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    val fetching = fetchingFull != null
    val error = fullContent.error?.takeIf { fullContent.enabled && !showsFullContent && !fetching }
    val full = showsFullContent || error != null
    val label = versionLabel(fetchingFull ?: full)
    Box {
        IconButton(
            onClick = { open = true },
            // A second fetch of the same article mustn't start while one is under way.
            enabled = !fetching,
            modifier = Modifier.semantics { role = Role.DropdownList },
        ) {
            when {
                fetching ->
                    CircularProgressIndicator(
                        modifier =
                            Modifier.size(20.dp).semantics {
                                contentDescription = "Article version: $label, fetching"
                            },
                        strokeWidth = 2.dp,
                    )
                error != null ->
                    Icon(
                        painterResource(R.drawable.ic_error),
                        contentDescription = "Article version: $label, couldn't be fetched",
                        tint = MaterialTheme.colorScheme.error,
                    )
                else ->
                    Icon(
                        painterResource(versionIcon(full)),
                        contentDescription = "Article version: $label",
                        tint = actionTint(active = false),
                    )
            }
        }
        AttachedMenu(expanded = open, onDismissRequest = { open = false }) {
            for (option in listOf(true, false)) {
                val isSelected = option == full
                val description =
                    when {
                        !option -> null
                        error != null -> "Couldn't be fetched ($error). Choose it to try again."
                        else -> "Fetched from the source"
                    }
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(versionLabel(option))
                            description?.let {
                                Text(
                                    it,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    },
                    leadingIcon = {
                        Icon(painterResource(versionIcon(option)), contentDescription = null)
                    },
                    trailingIcon =
                        if (isSelected) {
                            {
                                Icon(
                                    painterResource(R.drawable.ic_check),
                                    contentDescription = null,
                                )
                            }
                        } else null,
                    onClick = {
                        open = false
                        when {
                            option && error != null -> onRetry()
                            !isSelected || option != fullContent.enabled -> onSelect(option)
                        }
                    },
                    modifier = Modifier.semantics { selected = isSelected },
                )
            }
        }
    }
}

private fun versionLabel(full: Boolean): String = if (full) "Full content" else "Feed content"

private fun versionIcon(full: Boolean): Int =
    if (full) R.drawable.ic_page_text else R.drawable.ic_page

/**
 * A menu touching the button that opens it. Material's `DropdownMenu` keeps 48dp clear of the
 * window's edges, which leaves a menu opened from the bottom bar floating above it.
 */
@Composable
private fun AttachedMenu(
    expanded: Boolean,
    onDismissRequest: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    if (!expanded) return
    Popup(
        popupPositionProvider = AttachedToAnchor,
        onDismissRequest = onDismissRequest,
        properties = PopupProperties(focusable = true),
    ) {
        Surface(
            shape = MenuDefaults.shape,
            color = MenuDefaults.containerColor,
            tonalElevation = MenuDefaults.TonalElevation,
            shadowElevation = MenuDefaults.ShadowElevation,
        ) {
            Column(
                Modifier.padding(vertical = 8.dp)
                    .width(IntrinsicSize.Max)
                    .verticalScroll(rememberScrollState()),
                content = content,
            )
        }
    }
}

/**
 * Below the anchor where there's room (a top bar's button), otherwise above it; over the anchor
 * only when neither side has room.
 */
internal object AttachedToAnchor : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val x =
            if (layoutDirection == LayoutDirection.Ltr) anchorBounds.left
            else anchorBounds.right - popupContentSize.width
        val roomBelow = windowSize.height - anchorBounds.bottom
        val below = popupContentSize.height <= roomBelow || roomBelow >= anchorBounds.top
        val y = if (below) anchorBounds.bottom else anchorBounds.top - popupContentSize.height
        return IntOffset(
            x.coerceIn(0, maxOf(0, windowSize.width - popupContentSize.width)),
            y.coerceIn(0, maxOf(0, windowSize.height - popupContentSize.height)),
        )
    }
}
