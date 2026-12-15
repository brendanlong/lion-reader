package com.lionreader.app.share

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.lionreader.shared.account.SubscribeState
import com.lionreader.shared.api.FeedPreview
import java.net.URI
import kotlinx.coroutines.delay

private const val CLOSE_AFTER_MILLIS = 1_200L

/** How many of the feed's latest entries the preview names. */
private const val PREVIEW_ENTRIES = 3

class DialogButton(val label: String, val enabled: Boolean = true, val onClick: () -> Unit)

/**
 * The share dialog: [confirm] beside a close button labelled [closeLabel], or just "Close". It
 * scrolls, so large text never pushes the buttons off screen.
 */
@Composable
fun ShareDialog(
    title: String,
    onClose: () -> Unit,
    confirm: DialogButton? = null,
    closeLabel: String = "Close",
    content: @Composable () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = { Column(Modifier.verticalScroll(rememberScrollState())) { content() } },
        confirmButton = {
            if (confirm != null) {
                TextButton(onClick = confirm.onClick, enabled = confirm.enabled) {
                    Text(confirm.label)
                }
            } else TextButton(onClick = onClose) { Text(closeLabel) }
        },
        dismissButton = confirm?.let { { TextButton(onClick = onClose) { Text(closeLabel) } } },
    )
}

/** Calls [onClose] once the dialog's message has had time to be read (longer for TalkBack). */
@Composable
fun CloseSoon(onClose: () -> Unit) {
    val accessibility = LocalAccessibilityManager.current
    LaunchedEffect(Unit) {
        delay(
            accessibility?.calculateRecommendedTimeoutMillis(
                CLOSE_AFTER_MILLIS,
                containsText = true,
            ) ?: CLOSE_AFTER_MILLIS
        )
        onClose()
    }
}

/**
 * Subscribing to a shared link that's a feed ([com.lionreader.shared.account.FeedSubscriber]):
 * previews it, and subscribes once the user confirms.
 */
@Composable
fun SubscribeDialog(
    state: SubscribeState,
    onSubscribe: () -> Unit,
    onRetry: () -> Unit,
    onOpenApp: () -> Unit,
    onClose: () -> Unit,
) {
    val title = "Subscribe in Lion Reader"
    when (state) {
        SubscribeState.LoadingPreview ->
            ShareDialog(title, onClose) {
                Lead("This link is a feed, not an article.")
                Row(Modifier.padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(
                        Modifier.size(20.dp).clearAndSetSemantics {},
                        strokeWidth = 2.dp,
                    )
                    Spacer(Modifier.width(12.dp))
                    Text("Loading a preview…")
                }
            }
        is SubscribeState.Ready ->
            ShareDialog(
                title,
                onClose,
                confirm =
                    // Disabled in place, so focus stays on it.
                    if (state.subscribing) DialogButton("Subscribing…", enabled = false) {}
                    else DialogButton("Subscribe", onClick = onSubscribe),
                closeLabel = if (state.subscribing) "Close" else "Cancel",
            ) {
                Lead("This link is a feed, not an article. Subscribe to it instead?")
                FeedSummary(state.feed)
            }
        is SubscribeState.Subscribed -> {
            CloseSoon(onClose)
            ShareDialog(title, onClose) {
                Lead(
                    if (state.title.isBlank()) "Subscribed." else "Subscribed to “${state.title}”."
                )
            }
        }
        is SubscribeState.AlreadySubscribed ->
            ShareDialog(title, onClose) {
                Lead(
                    if (state.title.isBlank()) "You're already subscribed to this feed."
                    else "You're already subscribed to “${state.title}”."
                )
            }
        is SubscribeState.Failed ->
            ShareDialog(
                title,
                onClose,
                confirm =
                    when {
                        state.needsSignIn -> DialogButton("Open Lion Reader", onClick = onOpenApp)
                        state.canRetry -> DialogButton("Try again", onClick = onRetry)
                        else -> null
                    },
            ) {
                Lead(state.message)
            }
    }
}

/** The dialog's first line, which says what's happening: announced as it changes. */
@Composable
private fun Lead(text: String) {
    Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}

/**
 * Enough of the feed to tell it's the right one, as one TalkBack stop. Plain text: it's the feed's
 * to say, so never HTML and never a link.
 */
@Composable
private fun FeedSummary(feed: FeedPreview) {
    Column(
        Modifier.padding(top = 12.dp).semantics(mergeDescendants = true) {},
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            feed.title.ifBlank { "Untitled feed" },
            style = MaterialTheme.typography.titleMedium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        hostOf(feed.siteUrl ?: feed.url)?.let {
            Text(
                it,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        feed.description
            ?.takeIf { it.isNotBlank() }
            ?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        val latest = feed.sampleEntries.mapNotNull { it.title?.takeIf(String::isNotBlank) }
        if (latest.isNotEmpty()) {
            Text(
                "Latest",
                Modifier.padding(top = 8.dp),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            latest.take(PREVIEW_ENTRIES).forEach {
                Text(it, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

private fun hostOf(url: String): String? = runCatching {
    URI(url).host
}
    .getOrNull()
    ?.removePrefix("www.")
    ?.takeIf { it.isNotBlank() }
