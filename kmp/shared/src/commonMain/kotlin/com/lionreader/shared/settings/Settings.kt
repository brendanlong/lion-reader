package com.lionreader.shared.settings

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.MutablePreferences
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.floatPreferencesKey
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import com.lionreader.shared.api.CloudSpeechPause
import com.lionreader.shared.api.VoiceModels
import com.lionreader.shared.narration.resolveEnhancedVoice
import com.lionreader.shared.sync.DEFAULT_CONTENT_BUDGET_MEGABYTES
import com.lionreader.shared.sync.RetentionPolicy
import com.lionreader.shared.sync.megabytes
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map

enum class ThemeChoice {
    SYSTEM,
    LIGHT,
    DARK,
    /** Dark on pure black, for OLED screens. */
    BLACK,
    EPAPER,
}

/** The web reader's font choices; `key` matches the app's `assets/reader/appearance.json`. */
enum class ReaderFont(val key: String, val label: String, val cssFamily: String) {
    SYSTEM("system", "System", "sans-serif"),
    MERRIWEATHER("merriweather", "Merriweather", "'Merriweather', Georgia, serif"),
    LITERATA("literata", "Literata", "'Literata', Georgia, serif"),
    INTER("inter", "Inter", "'Inter', sans-serif"),
    SOURCE_SANS("source-sans", "Source Sans", "'Source Sans 3', sans-serif"),
}

enum class TextSize(val key: String, val label: String) {
    SMALL("small", "Small"),
    MEDIUM("medium", "Medium"),
    LARGE("large", "Large"),
    X_LARGE("x-large", "Extra large"),
}

/** How often the app syncs while it isn't open; [minutes] is null for never. */
enum class SyncInterval(val minutes: Long?, val label: String) {
    FIFTEEN_MINUTES(15, "15 minutes"),
    THIRTY_MINUTES(30, "30 minutes"),
    HOUR(60, "1 hour"),
    FOUR_HOURS(240, "4 hours"),
    NEVER(null, "Never"),
}

/**
 * When the reader marks an article read by itself: as it opens, once it's finished (its end on
 * screen, or narration done with its text), or never. The web's `useMarkReadOn` is the same.
 */
enum class MarkReadOn(val label: String) {
    OPENED("Opened"),
    FINISHED("Finished"),
    NEVER("Never"),
}

/** Where narration audio comes from. */
enum class NarrationEngine {
    DEVICE,
    CLOUD,
    /** Phonon, on this device, once its model is downloaded. */
    ENHANCED;

    /**
     * The engine narration uses: the device's voices instead of cloud ones when the server offers
     * the account none (no provider key, or a plan without them) or couldn't be reached, for which
     * pass an empty list. [cloudVoices] is null until the server has answered, when the choice
     * stands. The web's `narrationProvider` is the same.
     */
    fun inUse(cloudVoices: VoiceModels?): NarrationEngine =
        if (this == CLOUD && cloudVoices?.models?.isEmpty() == true) DEVICE else this
}

/** Per-device settings, like the web's localStorage ones. */
data class AppSettings(
    val theme: ThemeChoice = ThemeChoice.SYSTEM,
    val font: ReaderFont = ReaderFont.SYSTEM,
    val textSize: TextSize = TextSize.MEDIUM,
    val justify: Boolean = false,
    val unreadOnly: Boolean = true,
    /**
     * Lists by date run oldest first (Recently Read: earliest read first), as the web's sort
     * toggle. One choice for every list; orders by score or position aren't kept (see `shownSort`).
     */
    val oldestFirst: Boolean = false,
    val retentionDays: Int = 30,
    /** How much downloaded article text may take ([RetentionPolicy.contentBudgetBytes]). */
    val contentBudgetMegabytes: Int = DEFAULT_CONTENT_BUDGET_MEGABYTES,
    val syncInterval: SyncInterval = SyncInterval.THIRTY_MINUTES,
    /** A sync when the app comes on screen (see `HomeViewModel.refreshOnOpen`). */
    val syncOnOpen: Boolean = true,
    /**
     * The periodic and on-open syncs wait for Wi-Fi (any unmetered network). Pull-to-refresh and
     * sending the user's changes don't.
     */
    val automaticSyncWifiOnly: Boolean = true,
    /** Drawer tags shown with their feeds; the rest are collapsed. */
    val expandedTags: Set<String> = emptySet(),
    /** Leave feeds and tags with nothing unread out of the drawer. */
    val hideEmptyLists: Boolean = false,
    /** The drawer shows how many articles each list has unread. */
    val showUnreadCounts: Boolean = true,
    val markReadOn: MarkReadOn = MarkReadOn.OPENED,
    /** Off for e-readers, where animation only smears. */
    val animations: Boolean = true,
    /** Swipes move lists and articles a page at a time (for e-readers), rather than scrolling. */
    val pageScrolling: Boolean = false,
    /** The volume buttons turn pages in lists and articles. */
    val volumeKeyPaging: Boolean = false,
    /** The text-to-speech voice's name; null for the engine's default. */
    val narrationVoice: String? = null,
    val narrationSpeed: Float = 1f,
    /** Keep the paragraph being read on screen. */
    val narrationAutoScroll: Boolean = true,
    /** When an article ends, narration goes on to the next one in the list. */
    val narrationContinue: Boolean = true,
    val narrationEngine: NarrationEngine = NarrationEngine.CLOUD,
    /** The cloud voice model (`provider:model`) and voice; null for the server's defaults. */
    val cloudVoiceModel: String? = null,
    val cloudVoice: String? = null,
    /** Silence after each chunk of cloud speech. */
    val cloudVoicePauseSeconds: Float = CloudSpeechPause.DEFAULT_SECONDS,
    /** The enhanced voice's id (the web's); null for the default (see [resolveEnhancedVoice]). */
    val enhancedVoice: String? = null,
) {
    val retention: RetentionPolicy
        get() =
            RetentionPolicy(
                windowDays = retentionDays,
                contentBudgetBytes = megabytes(contentBudgetMegabytes),
            )
}

/** [defaults]: what a setting the user hasn't changed is (the device's, e.g. an e-reader's). */
class SettingsRepository(private val store: DataStore<Preferences>, val defaults: AppSettings) {
    val settings: Flow<AppSettings> = store.data.map { it.toSettings(defaults) }

    suspend fun update(transform: (AppSettings) -> AppSettings) {
        store.edit { prefs -> prefs.update(defaults, transform) }
    }
}

/**
 * Where each setting is kept: its key, and how to read it from and set it on [AppSettings]. A new
 * setting needs a line here as well as its field (SettingsStorageTest checks there's one per
 * field). Keys and stored types are what's on devices already; don't change them.
 */
internal val STORED_SETTINGS: List<Stored<*>> =
    listOf(
        enumStored("theme", { theme }) { copy(theme = it) },
        enumStored("font", { font }) { copy(font = it) },
        enumStored("text_size", { textSize }) { copy(textSize = it) },
        Stored(booleanPreferencesKey("justify"), { justify }) { copy(justify = it) },
        Stored(booleanPreferencesKey("unread_only"), { unreadOnly }) { copy(unreadOnly = it) },
        Stored(booleanPreferencesKey("oldest_first"), { oldestFirst }) { copy(oldestFirst = it) },
        Stored(intPreferencesKey("retention_days"), { retentionDays }) {
            copy(retentionDays = it)
        },
        Stored(intPreferencesKey("content_budget_megabytes"), { contentBudgetMegabytes }) {
            copy(contentBudgetMegabytes = it)
        },
        enumStored("sync_interval", { syncInterval }) { copy(syncInterval = it) },
        Stored(booleanPreferencesKey("sync_on_open"), { syncOnOpen }) { copy(syncOnOpen = it) },
        Stored(booleanPreferencesKey("automatic_sync_wifi_only"), { automaticSyncWifiOnly }) {
            copy(automaticSyncWifiOnly = it)
        },
        Stored(stringSetPreferencesKey("expanded_tags"), { expandedTags }) {
            copy(expandedTags = it)
        },
        Stored(booleanPreferencesKey("hide_empty_lists"), { hideEmptyLists }) {
            copy(hideEmptyLists = it)
        },
        Stored(booleanPreferencesKey("show_unread_counts"), { showUnreadCounts }) {
            copy(showUnreadCounts = it)
        },
        enumStored("mark_read_on", { markReadOn }) { copy(markReadOn = it) },
        Stored(booleanPreferencesKey("animations"), { animations }) { copy(animations = it) },
        Stored(booleanPreferencesKey("page_scrolling"), { pageScrolling }) {
            copy(pageScrolling = it)
        },
        Stored(booleanPreferencesKey("volume_key_paging"), { volumeKeyPaging }) {
            copy(volumeKeyPaging = it)
        },
        Stored(stringPreferencesKey("narration_voice"), { narrationVoice }) {
            copy(narrationVoice = it)
        },
        Stored(floatPreferencesKey("narration_speed"), { narrationSpeed }) {
            copy(narrationSpeed = it)
        },
        Stored(booleanPreferencesKey("narration_auto_scroll"), { narrationAutoScroll }) {
            copy(narrationAutoScroll = it)
        },
        Stored(booleanPreferencesKey("narration_continue"), { narrationContinue }) {
            copy(narrationContinue = it)
        },
        enumStored("narration_engine", { narrationEngine }) { copy(narrationEngine = it) },
        Stored(stringPreferencesKey("cloud_voice_model"), { cloudVoiceModel }) {
            copy(cloudVoiceModel = it)
        },
        Stored(stringPreferencesKey("cloud_voice"), { cloudVoice }) { copy(cloudVoice = it) },
        Stored(floatPreferencesKey("cloud_voice_pause_seconds"), { cloudVoicePauseSeconds }) {
            copy(cloudVoicePauseSeconds = it)
        },
        Stored(stringPreferencesKey("enhanced_voice"), { enhancedVoice }) {
            copy(enhancedVoice = it)
        },
    )

internal fun Preferences.toSettings(defaults: AppSettings = AppSettings()): AppSettings =
    STORED_SETTINGS.fold(defaults) { settings, stored -> stored.read(this, settings) }

/**
 * Stores only the settings [transform] changes, so one the user never set isn't written and keeps
 * following [defaults] when they change (#2280).
 */
internal fun MutablePreferences.update(
    defaults: AppSettings,
    transform: (AppSettings) -> AppSettings,
) {
    val old = toSettings(defaults)
    val new = transform(old)
    STORED_SETTINGS.forEach { it.writeIfChanged(this, old, new) }
}

/**
 * A setting kept under [key]. A null value isn't stored (the key is removed), so it reads back as
 * the default: right for the nullable settings, whose defaults are null.
 */
internal class Stored<S : Any>(
    private val key: Preferences.Key<S>,
    private val get: AppSettings.() -> S?,
    private val set: AppSettings.(S) -> AppSettings,
) {
    /** A missing value leaves the default. */
    fun read(prefs: Preferences, settings: AppSettings): AppSettings =
        prefs[key]?.let { settings.set(it) } ?: settings

    fun writeIfChanged(prefs: MutablePreferences, old: AppSettings, new: AppSettings) {
        val value = new.get()
        if (value == old.get()) return
        value?.let { prefs[key] = it } ?: prefs.remove(key)
    }
}

/** An enum, kept by name; a name it doesn't know (an older or newer app's) leaves the default. */
private inline fun <reified E : Enum<E>> enumStored(
    name: String,
    noinline get: AppSettings.() -> E,
    noinline set: AppSettings.(E) -> AppSettings,
) =
    Stored(stringPreferencesKey(name), { get().name }) { stored ->
        runCatching { enumValueOf<E>(stored) }.getOrNull()?.let { set(it) } ?: this
    }
