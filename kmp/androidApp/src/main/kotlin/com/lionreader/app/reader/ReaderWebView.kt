package com.lionreader.app.reader

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Rect
import android.graphics.RectF
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.ScrollIndicatorState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.lionreader.app.copyLink
import com.lionreader.app.openWebPage
import com.lionreader.app.saveWebPage
import com.lionreader.app.shareWebPage
import com.lionreader.app.ui.PAGE_FRACTION
import com.lionreader.app.ui.PageLayer
import com.lionreader.app.ui.PageTurns
import com.lionreader.app.ui.scrollbar
import com.lionreader.shared.data.ReadingPosition
import com.lionreader.shared.reader.AppearanceTokens
import com.lionreader.shared.reader.linkTarget
import com.lionreader.shared.reader.readerDocument
import kotlin.math.abs
import kotlin.math.roundToInt
import org.json.JSONArray
import org.json.JSONObject

/**
 * The article: untrusted (server-sanitized) HTML next to the app's credentials, so hardened as
 * SECURITY.md §1 requires. Bundled fonts and the script come through [WebViewAssetLoader] rather
 * than file:// access. The only WebView in the app (entry HTML can hold MathML, SVG, tables and
 * embeds), with the article's header in it too. It fills the page and scrolls itself: sized to its
 * content inside a scrolling layout, a WebView stays blank until it has measured.
 *
 * It shows [content] ([readerContent]) in a page with [shell] ([readerShell]), swapping each new
 * article into the page it has rather than loading another, which is what makes an article appear
 * at once; a new shell (another font, theme or text size) loads a new page. A new [visit] shows it
 * afresh even when it's unchanged (unzoomed, from [position], not where the last visit left it). A
 * visit with no [position] yet starts at [saved], the reader's saved position in the article
 * (#2490), going to it again if it changes before the reader moves (one from the server arriving
 * late). [onPosition] is told the reader's position as they move through the article, or narration
 * takes them through it. [onDrawn] is called once the page's next frame draws [content] (and on
 * recomposing while it does, so a new [onDrawn] hears too), so a screen can wait for the article
 * rather than show the last one. [hidden]: it's behind something else, so it's kept from
 * accessibility services and focus. [onEndShown] is told whether the bottom of the article is on
 * screen, as that changes.
 */
@Composable
fun ReaderWebView(
    shell: String,
    content: String,
    visit: Any?,
    position: ScrollPosition,
    saved: ReadingPosition?,
    onPosition: (ReadingPosition) -> Unit,
    narration: ReaderNarration,
    paging: ReaderPaging,
    hidden: Boolean,
    onDrawn: () -> Unit,
    onEndShown: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val current by rememberUpdatedState(narration)
    val shown = remember { arrayOfNulls<ReaderView>(1) }
    // Keys the page's WebView: a new one each renderer loss. Not per visit, which would replace
    // the WebView, and its page, on the next article after any loss.
    var generation by remember { mutableIntStateOf(0) }
    // Giving up is on the article: the next visit, or article, in this page tries again.
    val losses = remember(visit) { RendererLosses() }
    val currentLosses by rememberUpdatedState(losses)
    val turns = paging.turns
    if (turns != null) {
        DisposableEffect(turns) {
            val unregister = turns.register(PageLayer.ARTICLE) { shown[0]?.turnPage(it) ?: false }
            onDispose { unregister() }
        }
    }
    if (losses.gaveUp) {
        Box(modifier.padding(16.dp)) { Text("This article couldn't be shown.") }
        // What the page shows instead.
        SideEffect { onDrawn() }
        return
    }
    var linkPress by remember(content) { mutableStateOf<LinkPress?>(null) }
    var scrolled by remember { mutableStateOf<ScrollIndicatorState?>(null) }
    Box(modifier.scrollbar { scrolled }) {
        key(generation) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { context ->
                    ReaderView(context)
                        .also {
                            shown[0] = it
                            scrolled = it.scrollIndicator
                        }
                        .apply {
                            // For our scripts; the CSP keeps anything else from running.
                            @SuppressLint("SetJavaScriptEnabled")
                            settings.javaScriptEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.domStorageEnabled = false
                            // Pinch to zoom, without the on-screen +/- buttons.
                            settings.builtInZoomControls = true
                            settings.displayZoomControls = false
                            setBackgroundColor(android.graphics.Color.TRANSPARENT)
                            isVerticalScrollBarEnabled = false
                            // Drawn into its own layer, so the pager moving it shifts a
                            // finished picture: on some devices a WebView that's moved
                            // mid-swipe draws a blank frame.
                            setLayerType(View.LAYER_TYPE_HARDWARE, null)
                            if (
                                WebViewFeature.isFeatureSupported(
                                    WebViewFeature.WEB_MESSAGE_LISTENER
                                )
                            ) {
                                WebViewCompat.addWebMessageListener(
                                    this,
                                    "lionReader",
                                    setOf(ASSET_ORIGIN),
                                ) { _, message, _, isMainFrame, _ ->
                                    if (isMainFrame) onPageMessage(message.data ?: "", current)
                                }
                            }
                            webViewClient =
                                ReaderWebViewClient(
                                    WebViewAssetLoader.Builder()
                                        .addPathHandler(
                                            "/assets/",
                                            WebViewAssetLoader.AssetsPathHandler(context),
                                        )
                                        .build(),
                                    onRendererLost = {
                                        currentLosses.lost(it)
                                        generation++
                                    },
                                )
                        }
                },
                update = { view ->
                    // It mustn't be used any more; a new one is on its way.
                    if (view.rendererLost) return@AndroidView
                    view.position = position
                    view.onDrawn = onDrawn
                    view.onEndShown = onEndShown
                    view.onPosition = onPosition
                    view.show(shell, content, visit, saved)
                    view.importantForAccessibility =
                        if (hidden) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                        else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                    view.isFocusable = !hidden
                    view.smoothScroll = paging.smoothScroll
                    view.pageScrolling = paging.swipes
                    view.highlight(narration.paragraph, narration.autoScroll, narration.playing)
                    view.onListenFrom = narration.onListenFrom
                    // Here, not in the factory: each article has its own linkPress.
                    view.onLinkLongPress = { linkPress = it }
                    if (view.drawn == content) onDrawn()
                },
                onRelease = { it.destroy() },
            )
        }
        linkPress?.let { LinkMenu(it) { linkPress = null } }
    }
}

/**
 * How far down the article the reader is ([fraction] of its height) on this visit, kept outside the
 * WebView, which can be replaced (the system reclaims renderers of apps in the background) or
 * reload (text size, the summary), so the page comes back exactly there rather than to the top.
 * Null until the reader has a place on this visit, when their saved position, or else paused
 * narration's paragraph, is gone to instead.
 */
class ScrollPosition(var fraction: Float? = null) {
    companion object {
        val Saver: Saver<ScrollPosition, Float> =
            Saver(save = { it.fraction }, restore = { ScrollPosition(it) })
    }
}

/** A long press on a link in the page: its address, and where (the view's pixels). */
internal data class LinkPress(val url: String, val x: Float, val y: Float)

/**
 * What a long press on a link offers, where it was pressed: the most common first (Open, as a tap
 * does), then saving it to Lion Reader, then the system's Share and Copy, as browsers' link menus
 * end.
 */
@Composable
internal fun LinkMenu(press: LinkPress, onDismiss: () -> Unit) {
    val context = LocalContext.current
    fun act(action: () -> Unit) {
        onDismiss()
        action()
    }
    Box(Modifier.offset { IntOffset(press.x.roundToInt(), press.y.roundToInt()) }) {
        DropdownMenu(expanded = true, onDismissRequest = onDismiss) {
            // Where it goes, before choosing what to do with it.
            Text(
                press.url,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier =
                    Modifier.widthIn(max = 280.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            )
            DropdownMenuItem(
                text = { Text("Open") },
                onClick = { act { context.openWebPage(press.url) } },
            )
            DropdownMenuItem(
                text = { Text("Save") },
                onClick = { act { context.saveWebPage(press.url) } },
            )
            DropdownMenuItem(
                text = { Text("Share") },
                onClick = { act { context.shareWebPage(press.url, null) } },
            )
            DropdownMenuItem(
                text = { Text("Copy link") },
                onClick = { act { context.copyLink(press.url) } },
            )
        }
    }
}

/**
 * A page whose renderer went away gets a new WebView. The system reclaiming renderers is routine
 * (low-memory e-readers do it often); a page whose renderer crashes [MAX_RENDERER_CRASHES] times
 * within [CRASH_WINDOW_MILLIS] is given up on, whether or not it loaded in between, so one that
 * crashes just after loading doesn't reload for ever.
 */
internal class RendererLosses(private val now: () -> Long = SystemClock::elapsedRealtime) {
    private val crashes = ArrayDeque<Long>()
    var gaveUp by mutableStateOf(false)
        private set

    fun lost(crashed: Boolean) {
        if (crashed) {
            val at = now()
            crashes.addLast(at)
            while (at - crashes.first() > CRASH_WINDOW_MILLIS) crashes.removeFirst()
            if (crashes.size >= MAX_RENDERER_CRASHES) gaveUp = true
        }
    }
}

internal const val CRASH_WINDOW_MILLIS = 60_000L
internal const val MAX_RENDERER_CRASHES = 3

/**
 * The article's narration in the page. The reader's narration.js is the web's own code (bundled
 * from `src/lib/narration/app-reader.ts`), so the app numbers, speaks and highlights an article
 * exactly as the web does, offline included. [paragraph] is the one to highlight, if any.
 * [onParagraphs] gets the text to speak once the page has extracted it, [onTap] the paragraph the
 * user tapped, [onVisible] the first one on screen (null for none) as that changes, and
 * [onListenFrom] the paragraph a selection starts in, when its menu's Listen is tapped (offered
 * only when this is given). Starting to [play], it scrolls to [paragraph], as each new paragraph
 * does.
 */
data class ReaderNarration(
    val paragraph: Int? = null,
    val playing: Boolean = false,
    val autoScroll: Boolean = true,
    val onParagraphs: (List<String>) -> Unit = {},
    val onTap: (Int) -> Unit = {},
    val onVisible: (Int?) -> Unit = {},
    val onListenFrom: ((Int) -> Unit)? = null,
)

/**
 * How the page scrolls. With [swipes] (page mode, for e-readers) a swipe up or down moves it
 * [PAGE_FRACTION] of the screen at once rather than scrolling with the finger; [turns], when given
 * (the article on screen), has the volume buttons do the same. [smoothScroll]: narration scrolls to
 * its paragraph smoothly rather than jumping (off with animations).
 */
data class ReaderPaging(
    val swipes: Boolean = false,
    val turns: PageTurns? = null,
    val smoothScroll: Boolean = true,
)

/**
 * Decides, once per gesture and as soon as its direction is clear, whether the article pager may
 * have it, like the web's swipe: only a drag at least [SWIPE_RATIO] times as far sideways as up or
 * down turns the page. Anything steeper stays the WebView's for the whole gesture, so a scroll that
 * drifts sideways never turns into a page turn halfway through. A sideways drag that starts on a
 * wide table or code block (reported by scroll-detect.js) also stays the WebView's while the block
 * can still scroll that way, as does one on a pinch-zoomed page that can still pan that way: only a
 * swipe that starts with the page against its edge turns the article. It has to be decided here,
 * synchronously, before the pager's touch slop is crossed; Compose honors
 * [requestDisallowInterceptTouchEvent] for the rest of the gesture. In page mode a scroll it keeps
 * becomes a page turn instead ([turnPage]), unless it began as a long press: dragging after one
 * extends a text selection.
 */
@SuppressLint("ViewConstructor")
private class ReaderView(context: Context) : WebView(context) {
    var sideScrollers: List<SideScroller> = emptyList()

    /**
     * The shell of the page loaded, the address of the load (each its own, so the WebView's reports
     * about a load it has since replaced are told apart), and whether it has finished.
     */
    private var shell: String? = null
    private var load: String? = null
    private var loads = 0
    private var shellLoaded = false

    /** What's shown, and on which visit. */
    private var content: String? = null
    private var visit: Any? = null

    /** The content the page's next frame draws, once the WebView has said so. */
    var drawn: String? = null
        private set(value) {
            field = value
            updateEndShown()
        }

    var onDrawn: () -> Unit = {}
    private var drawRequests = 0L

    /**
     * Shows [content] in a page with [shell], on [visit], [saved] its position: see
     * [ReaderWebView].
     */
    fun show(shell: String, content: String, visit: Any?, saved: ReadingPosition?) {
        this.saved = saved
        // Nothing is shown afresh: a new visit to an empty page is the same empty page.
        val sameVisit = visit == this.visit || content.isEmpty()
        if (shell == this.shell && content == this.content && sameVisit) return goToSaved()
        if (visit != this.visit || this.content.isNullOrEmpty()) {
            followsSaved = position.fraction == null
        } else if (content != this.content) {
            // The reader changed what's shown (the summary, the other body): it's placed for that.
            followsSaved = false
        }
        // The article it shows, with its summary on or off: the reader stays where they are,
        // unless their place is the top (where a summary coming on shows).
        val keepPlace =
            visit == this.visit &&
                content.isNotEmpty() &&
                !this.content.isNullOrEmpty() &&
                (position.fraction ?: 0f) > 0f
        if (visit != this.visit && zoomed) zoomBy(resources.displayMetrics.density / pageScale)
        this.content = content
        this.visit = visit
        drawn = null
        // Until the page says otherwise of the new article.
        pageEndShown = false
        // A draw still to be reported is of what was shown before.
        drawRequests++
        pageReady = false
        restoring = true
        if (shell == this.shell && shellLoaded) {
            // Its scripts (narration.js) and the reader's place go with it, so the page is as a
            // load of it would leave it.
            val place = if (keepPlace) "" else placeScript()
            val toSaved = restored != null
            evaluateJavascript(
                "lionNarration.replaceArticle(${JSONObject.quote(content)}, $keepPlace); $place" +
                    " window.scrollY / document.documentElement.scrollHeight"
            ) { fraction ->
                // Kept in place, the page has moved under the reader's old fraction.
                placed(fraction, keepPlace || toSaved)
            }
            reportWhenDrawn(content)
            return
        }
        this.shell = shell
        shellLoaded = false
        sideScrollers = emptyList()
        val address = "$ASSET_ORIGIN/?load=${++loads}"
        load = address
        loadDataWithBaseURL(address, readerDocument(shell, content), "text/html", "utf-8", null)
    }

    /** A load is about to draw its first frame: what it shows can be. */
    fun onCommitVisible(url: String?) {
        if (url != load || rendererLost) return
        content?.let(::reportWhenDrawn)
    }

    /**
     * A load has finished, everything in it (images included) laid out: articles can be swapped in,
     * and for an unchanged article the place is exactly where it was.
     */
    fun onLoaded(url: String?) {
        if (url != load || rendererLost) return
        shellLoaded = true
        if (!restoring) return
        val place = placeScript()
        val toSaved = restored != null
        evaluateJavascript("$place window.scrollY / document.documentElement.scrollHeight") {
            placed(it, toSaved)
        }
    }

    /**
     * The saved position the page goes to while the reader hasn't moved on this visit (or changed
     * what it shows): see [ReaderWebView].
     */
    private var saved: ReadingPosition? = null
    private var followsSaved = false
    /** The saved position last gone to on this visit. */
    private var restored: ReadingPosition? = null

    /**
     * Where the page puts the reader: their [saved] position if it [followsSaved] and the article
     * has it, else [position].
     */
    private fun placeScript(): String {
        val saved = saved.takeIf { followsSaved }
        restored = saved
        val toPosition =
            "window.scrollTo(0, ${position.fraction ?: 0f} * document.documentElement.scrollHeight);"
        // An article the saved position isn't in (its text changed) starts where it would without
        // one, not where the page's last article was.
        return if (saved != null) "if (!${restoreScript(saved)}) $toPosition" else toPosition
    }

    private fun restoreScript(saved: ReadingPosition) =
        "lionNarration.restorePosition(${saved.element}, ${JSONObject.quote(saved.fingerprint)})"

    /**
     * The page has put the reader where [placeScript] said; [fraction] is where that is, for
     * [position] when [keep] (any place but [position]'s own).
     */
    private fun placed(fraction: String?, keep: Boolean) {
        if (keep) fraction?.toFloatOrNull()?.let { position.fraction = it }
        restoring = false
        goToSaved()
    }

    /** Goes to a [saved] position that changed after the page placed the reader. */
    private fun goToSaved() {
        val saved = saved ?: return
        if (!followsSaved || restoring || rendererLost || saved == restored) return
        if (content.isNullOrEmpty()) return
        restored = saved
        evaluateJavascript("${restoreScript(saved)};", null)
    }

    /** The reader moved through the article themselves: their saved position is behind them. */
    private fun moved() {
        restoring = false
        followsSaved = false
    }

    /**
     * Requested right behind a change, which the page runs first, so it answers with the first
     * frame that has it.
     */
    private fun reportWhenDrawn(content: String) {
        val request = drawRequests
        postVisualStateCallback(
            request,
            object : VisualStateCallback() {
                override fun onComplete(requestId: Long) {
                    if (requestId != drawRequests || content != this@ReaderView.content) return
                    drawn = content
                    onDrawn()
                }
            },
        )
    }

    /** Whether the page's narration script has run (it reports the paragraphs when it does). */
    var pageReady = false
    /** Its renderer is gone, so it can only be destroyed. */
    var rendererLost = false
    var position = ScrollPosition()

    /**
     * Until the page has loaded and gone back to [position], or the reader takes over (a touch, a
     * page turn), its scrolling isn't the reader's.
     */
    var restoring = true
        set(value) {
            field = value
            updateEndShown()
        }

    /** Told the current value at once, so a new view (after a renderer loss) clears an old one. */
    var onEndShown: (Boolean) -> Unit = {}
        set(value) {
            field = value
            value(endShown)
        }

    private var endShown = false

    /** What scroll-detect.js last said of the bottom of the page being on screen. */
    private var pageEndShown = false

    /**
     * The bottom of what's shown is on screen: it's drawn, back at the reader's place, and the page
     * says so. The page tells as its layout changes too (images loading), so a page that grows
     * under it stops counting.
     */
    private fun updateEndShown() {
        val shown =
            drawn != null &&
                drawn == content &&
                !content.isNullOrEmpty() &&
                !restoring &&
                !rendererLost &&
                pageEndShown
        if (shown == endShown) return
        endShown = shown
        onEndShown(shown)
    }

    private var wanted: Int? = null
    private var shown: Int? = null
    private var scroll = true
    var smoothScroll = true
    var pageScrolling = false

    /** A long press on a web link; anything else keeps the WebView's own (selecting text). */
    var onLinkLongPress: ((LinkPress) -> Unit)? = null

    private var scrolledTo by mutableIntStateOf(0)

    /** For the page's scrollbar: drawn in Compose, as the lists' are, rather than the WebView's. */
    val scrollIndicator =
        object : ScrollIndicatorState {
            override val scrollOffset: Int
                get() = scrolledTo

            override val contentSize: Int
                get() = computeVerticalScrollRange()

            override val viewportSize: Int
                get() = height
        }

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
        super.onScrollChanged(l, t, oldl, oldt)
        scrolledTo = t
        val range = computeVerticalScrollRange()
        if (!restoring && !rendererLost && range > 0) position.fraction = t.toFloat() / range
    }

    init {
        setOnLongClickListener { longPressLink() }
    }

    private fun longPressLink(): Boolean {
        val report = onLinkLongPress ?: return false
        val x = downX
        val y = downY
        val pressed = { href: String? ->
            linkTarget(href, ASSET_ORIGIN)?.let { report(LinkPress(it, x, y)) }
        }
        val hit = hitTestResult
        val handled =
            when (hit.type) {
                HitTestResult.SRC_ANCHOR_TYPE ->
                    linkTarget(hit.extra, ASSET_ORIGIN)?.also { pressed(it) } != null
                // A linked image: the hit is the image; the page says where the link goes. That
                // answer comes after the press is taken, so a linked image whose link isn't a web
                // page gets no menu, and not the WebView's own long press either.
                HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                    val reply =
                        Handler(Looper.getMainLooper()) { message ->
                            pressed(message.data.getString("url"))
                            true
                        }
                    requestFocusNodeHref(reply.obtainMessage())
                    true
                }
                else -> false
            }
        // The rest of the gesture is the menu's: a drag after it mustn't turn the article.
        if (handled) keep()
        return handled
    }

    fun onPageMessage(data: String, narration: ReaderNarration) {
        if (data.startsWith("[")) {
            sideScrollers = parseRects(data)
            return
        }
        val message = runCatching { JSONObject(data) }.getOrNull() ?: return
        when (message.optString("type")) {
            "narration" -> {
                val paragraphs = message.optJSONArray("paragraphs") ?: return
                narration.onParagraphs(List(paragraphs.length()) { paragraphs.getString(it) })
                pageReady = true
                shown = null
                // The reader's place wins over paused narration's; playing, the next paragraph
                // scrolls to it.
                highlight(wanted, scroll && position.fraction == null && saved == null)
            }
            "tap" -> narration.onTap(message.optInt("paragraph"))
            "visible" ->
                narration.onVisible(
                    if (message.isNull("paragraph")) null else message.optInt("paragraph")
                )
            "position" -> {
                if (!message.has("element")) return
                followsSaved = false
                onPosition(
                    ReadingPosition(message.getInt("element"), message.optString("fingerprint"))
                )
            }
            "end" -> {
                pageEndShown = message.optBoolean("shown")
                updateEndShown()
            }
        }
    }

    var onListenFrom: ((Int) -> Unit)? = null
    var onPosition: (ReadingPosition) -> Unit = {}

    /** The text selection's menu, with "Listen" (from here) once the page can narrate. */
    override fun startActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? =
        super.startActionMode(callback?.let(::ListenFromHere), type)

    private inner class ListenFromHere(private val wrapped: ActionMode.Callback) :
        ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
            val created = wrapped.onCreateActionMode(mode, menu)
            if (created) addListen(menu)
            return created
        }

        // The WebView rebuilds its items as the selection changes; Listen stays.
        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
            wrapped.onPrepareActionMode(mode, menu)
            addListen(menu)
            return true
        }

        private fun addListen(menu: Menu) {
            if (pageReady && onListenFrom != null && menu.findItem(LISTEN_FROM_HERE) == null) {
                // On the toolbar itself: "if room" puts it behind the overflow,
                // after Define, Copy, Select all and Share.
                @SuppressLint("AlwaysShowAction")
                menu
                    .add(Menu.NONE, LISTEN_FROM_HERE, 0, "Listen")
                    .setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
            }
        }

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
            if (item.itemId != LISTEN_FROM_HERE) return wrapped.onActionItemClicked(mode, item)
            // Asked before the menu closes, which clears the selection.
            evaluateJavascript("window.lionNarration && lionNarration.selectedParagraph()") { result
                ->
                result?.toIntOrNull()?.let { paragraph -> onListenFrom?.invoke(paragraph) }
                mode.finish()
            }
            return true
        }

        override fun onDestroyActionMode(mode: ActionMode) = wrapped.onDestroyActionMode(mode)

        // Where the floating toolbar goes: the WebView's own answer.
        override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
            if (wrapped is ActionMode.Callback2) wrapped.onGetContentRect(mode, view, outRect)
            else super.onGetContentRect(mode, view, outRect)
        }
    }

    private var playing = false

    fun highlight(paragraph: Int?, autoScroll: Boolean, playing: Boolean = this.playing) {
        wanted = paragraph
        scroll = autoScroll
        val started = playing && !this.playing
        this.playing = playing
        if (!pageReady || rendererLost || (shown == paragraph && !started)) return
        shown = paragraph
        // Narration takes the reader to its paragraph.
        if (autoScroll && paragraph != null) followsSaved = false
        evaluateJavascript(
            "window.lionNarration && " +
                "lionNarration.highlight(${paragraph ?: "null"}, $autoScroll, $smoothScroll)",
            null,
        )
    }

    /** The system touch slop: the pager waits for twice this ([pagerViewConfiguration]). */
    private val decideAfter = ViewConfiguration.get(context).scaledTouchSlop.toFloat()
    private var pointerId = MotionEvent.INVALID_POINTER_ID
    private var downX = 0f
    private var downY = 0f
    private var touched: SideScroller? = null

    /** Physical pixels per CSS pixel: the screen's density times the pinch zoom. */
    var pageScale = resources.displayMetrics.density
    // Not exactly the density at 1x: the reported scale is rounded.
    private val zoomed
        get() = pageScale > resources.displayMetrics.density * 1.01f

    private var deciding = false
    /** This gesture is a scroll kept from the pager (not a sideways one). */
    private var scrolling = false
    /** This gesture is a page turn: the WebView's own handling of it was cancelled. */
    private var turning = false
    /**
     * A second finger landed on a page turn: it's a pinch the WebView no longer has, not a turn.
     */
    private var pinchedTurn = false
    private val longPress = ViewConfiguration.getLongPressTimeout()

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                moved()
                pointerId = event.getPointerId(0)
                downX = event.x
                downY = event.y
                val pageX = (event.x + scrollX) / pageScale
                val pageY = (event.y + scrollY) / pageScale
                touched = sideScrollers.find { it.bounds.contains(pageX, pageY) }
                deciding = true
                scrolling = false
                turning = false
                pinchedTurn = false
            }
            // Two fingers aren't a page turn.
            MotionEvent.ACTION_POINTER_DOWN ->
                if (deciding) keep() else if (turning) pinchedTurn = true
            MotionEvent.ACTION_MOVE -> {
                if (deciding) {
                    val index = event.findPointerIndex(pointerId)
                    if (index >= 0)
                        decide(event.getX(index) - downX, abs(event.getY(index) - downY))
                }
                if (
                    pageScrolling &&
                        scrolling &&
                        !turning &&
                        event.eventTime - event.downTime < longPress
                ) {
                    turning = true
                    val cancel =
                        MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
                    super.onTouchEvent(cancel)
                    cancel.recycle()
                }
            }
            MotionEvent.ACTION_UP -> {
                deciding = false
                if (turning) {
                    turning = false
                    // A finger moving up moves down the page.
                    val index = event.findPointerIndex(pointerId)
                    val y = if (index >= 0) event.getY(index) else event.y
                    if (!pinchedTurn) turnPage(if (y < downY) 1 else -1)
                    return true
                }
            }
            MotionEvent.ACTION_CANCEL -> {
                deciding = false
                turning = false
            }
        }
        return turning || super.onTouchEvent(event)
    }

    /**
     * Moves the page [PAGE_FRACTION] of the screen down (1) or up (-1), at once; false unlaid out.
     */
    fun turnPage(direction: Int): Boolean {
        if (height == 0 || rendererLost) return false
        moved()
        val bottom = (computeVerticalScrollRange() - height).coerceAtLeast(0)
        val step = (height * PAGE_FRACTION).toInt()
        scrollTo(scrollX, (scrollY + direction * step).coerceIn(0, bottom))
        // A native scroll: the page sees no input, so it's told the reader moved.
        evaluateJavascript("window.lionNarration && lionNarration.readerMoved()", null)
        return true
    }

    /**
     * Rechecked on every move until it keeps the gesture or the pager takes it (a cancel), so a
     * drag that starts a little sideways and turns into a scroll is still kept.
     */
    private fun decide(dx: Float, dy: Float) {
        if (abs(dx) <= decideAfter && dy <= decideAfter) return
        val block = touched
        val wanted =
            when {
                abs(dx) < dy * SWIPE_RATIO -> true.also { scrolling = true }
                // A finger moving left scrolls the block's content right.
                else ->
                    (if (dx < 0) block?.canScrollRight else block?.canScrollLeft) == true ||
                        (zoomed && canScrollHorizontally(if (dx < 0) 1 else -1))
            }
        if (wanted) keep()
    }

    private fun keep() {
        deciding = false
        parent?.requestDisallowInterceptTouchEvent(true)
    }

    private companion object {
        /** The web's 2:1 (`MAX_VERTICAL_RATIO` in EntryContentHelpers.ts). */
        const val SWIPE_RATIO = 2f
    }
}

/** [bounds] in CSS pixels, page coordinates. */
private class SideScroller(
    val bounds: RectF,
    val canScrollLeft: Boolean,
    val canScrollRight: Boolean,
)

private const val LISTEN_FROM_HERE = 0x4c52

private fun parseRects(json: String?): List<SideScroller> = runCatching {
    val rects = JSONArray(json)
    List(rects.length()) { i ->
        val r = rects.getJSONArray(i)
        SideScroller(
            RectF(
                r.getDouble(0).toFloat(),
                r.getDouble(1).toFloat(),
                r.getDouble(2).toFloat(),
                r.getDouble(3).toFloat(),
            ),
            canScrollLeft = r.getInt(4) == 1,
            canScrollRight = r.getInt(5) == 1,
        )
    }
}
    .getOrDefault(emptyList())

// Lint's detector doesn't see the Kotlin override below (it does exist).
@SuppressLint("MissingOnRenderProcessGone")
private class ReaderWebViewClient(
    private val assets: WebViewAssetLoader,
    private val onRendererLost: (crashed: Boolean) -> Unit,
) : WebViewClient() {
    override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest,
    ): WebResourceResponse? = assets.shouldInterceptRequest(request.url)

    override fun onPageCommitVisible(view: WebView, url: String?) {
        (view as? ReaderView)?.onCommitVisible(url)
    }

    override fun onPageFinished(view: WebView, url: String?) {
        (view as? ReaderView)?.onLoaded(url)
    }

    override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) {
        (view as? ReaderView)?.pageScale = newScale
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url
        if (url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto") {
            runCatching {
                view.context.startActivity(
                    Intent(Intent.ACTION_VIEW, url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
        }
        return true
    }

    // A renderer crash (or the system reclaiming it) would otherwise take the
    // whole app down. Compose owns the view, so it's replaced there
    // (ReaderWebView), which destroys this one.
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        (view as? ReaderView)?.rendererLost = true
        onRendererLost(detail.didCrash())
        return true
    }
}

/**
 * For the article pager: twice the touch slop (as Android's own paging slop), so a page's
 * [ReaderView] has decided whether to keep a drag before the pager could take it.
 */
@Composable
fun pagerViewConfiguration(): androidx.compose.ui.platform.ViewConfiguration {
    val config = LocalViewConfiguration.current
    return remember(config) {
        object : androidx.compose.ui.platform.ViewConfiguration by config {
            override val touchSlop = config.touchSlop * 2
        }
    }
}

/** Where the bundled fonts and scripts are served from (the WebView's asset loader). */
const val ASSET_ORIGIN = "https://appassets.androidplatform.net"

/** The reader's sizing shared with the web, from the bundled `reader/appearance.json`. */
fun appearanceTokens(context: Context): AppearanceTokens =
    AppearanceTokens.parse(
        context.assets.open("reader/appearance.json").bufferedReader().use { it.readText() }
    )
