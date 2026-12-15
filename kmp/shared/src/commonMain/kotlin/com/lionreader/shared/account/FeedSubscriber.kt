package com.lionreader.shared.account

import com.lionreader.shared.api.ApiFailure
import com.lionreader.shared.api.FeedPreview
import com.lionreader.shared.api.apiFailure
import com.lionreader.shared.data.Reader
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/** Where subscribing to a feed the user shared is: [FeedSubscriber.state]. */
sealed interface SubscribeState {
    data object LoadingPreview : SubscribeState

    /** The feed, to confirm subscribing to; [subscribing] once the user has. */
    data class Ready(val feed: FeedPreview, val subscribing: Boolean = false) : SubscribeState

    data class Subscribed(val title: String) : SubscribeState

    data class AlreadySubscribed(val title: String) : SubscribeState

    /**
     * [message] says why. [canRetry] when trying again may work (the network, a busy server);
     * [needsSignIn] when the user isn't signed in.
     */
    data class Failed(
        val message: String,
        val canRetry: Boolean = false,
        val needsSignIn: Boolean = false,
    ) : SubscribeState
}

/**
 * Subscribes to the feed at [url], which the user shared to save but is a feed (`URL_IS_FEED`):
 * previews it, waits for the user to [subscribe], and says how that went. Nothing is queued for
 * later: a subscription needs the user to see what they're subscribing to, so a failure only offers
 * to [retry]. Requests run in [scope], so a subscribe the user confirmed finishes even if the
 * dialog closes; [onSubscribed] then brings the new subscription onto the device. [reader] (the
 * account's local data, when there is one) tells a feed the user already has from a new one, since
 * the server answers both the same.
 */
class FeedSubscriber(
    private val url: String,
    private val connection: ServerConnection,
    private val reader: Reader?,
    private val scope: CoroutineScope,
    private val isOnline: () -> Boolean,
    private val onSubscribed: () -> Unit,
) {
    private val _state = MutableStateFlow<SubscribeState>(SubscribeState.LoadingPreview)
    val state: StateFlow<SubscribeState> = _state

    /** What [retry] tries again: the preview, or subscribing to this feed. */
    private var failedFeed: FeedPreview? = null

    init {
        loadPreview()
    }

    /** Subscribes to the previewed feed; only once, however often the user taps. */
    fun subscribe() {
        val ready = _state.value as? SubscribeState.Ready ?: return
        if (ready.subscribing) return
        subscribeTo(ready.feed)
    }

    fun retry() {
        val failed = _state.value as? SubscribeState.Failed ?: return
        if (!failed.canRetry) return
        failedFeed?.let(::subscribeTo) ?: loadPreview()
    }

    private fun loadPreview() {
        _state.value = SubscribeState.LoadingPreview
        failedFeed = null
        scope.launch {
            _state.value =
                try {
                    val feed = connection.api.previewFeed(url)
                    val known = reader?.knownSubscriptionTo(feed.url)
                    if (known != null) SubscribeState.AlreadySubscribed(known.title ?: feed.title)
                    else SubscribeState.Ready(feed)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failure(e, "Lion Reader couldn't load this feed.")
                }
        }
    }

    private fun subscribeTo(feed: FeedPreview) {
        _state.value = SubscribeState.Ready(feed, subscribing = true)
        failedFeed = null
        scope.launch {
            _state.value =
                try {
                    val subscription = connection.api.subscribe(feed.url)
                    val title = subscription.title ?: feed.title
                    // The server returns a subscription the user already had as if new; the
                    // preview's URL may not be the one stored (a redirect), so check by id too.
                    if (reader?.knownSubscription(subscription.id) != null) {
                        SubscribeState.AlreadySubscribed(title)
                    } else {
                        onSubscribed()
                        SubscribeState.Subscribed(title)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    failedFeed = feed
                    failure(e, "Lion Reader couldn't subscribe to this feed.")
                }
        }
    }

    private fun failure(e: Exception, rejected: String): SubscribeState.Failed =
        when (val why = e.apiFailure()) {
            ApiFailure.SignedOut ->
                SubscribeState.Failed("Sign in to Lion Reader to subscribe.", needsSignIn = true)
            is ApiFailure.Rejected -> SubscribeState.Failed(why.message ?: rejected)
            ApiFailure.Unreachable if !isOnline() ->
                SubscribeState.Failed(
                    "You're offline. Connect and try again to subscribe.",
                    canRetry = true,
                )
            else ->
                SubscribeState.Failed(
                    why.message ?: "Couldn't reach Lion Reader. Try again in a moment.",
                    canRetry = true,
                )
        }
}
