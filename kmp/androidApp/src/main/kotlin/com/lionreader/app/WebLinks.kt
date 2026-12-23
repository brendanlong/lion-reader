package com.lionreader.app

import android.app.Activity
import android.app.ActivityManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.os.Build
import android.widget.Toast
import androidx.core.net.toUri
import androidx.lifecycle.Observer
import androidx.work.WorkInfo
import androidx.work.WorkManager
import com.lionreader.app.share.SaveNotifications
import com.lionreader.app.share.SaveWorker
import com.lionreader.app.share.ShareActivity
import com.lionreader.app.share.isOnline
import com.lionreader.shared.links.MAX_LINK_LENGTH

/** Opens a web page ([com.lionreader.shared.links.webUrl]) in the browser. */
fun Context.openWebPage(url: String) = startOrSay(Intent(Intent.ACTION_VIEW, url.toUri()))

fun Context.shareWebPage(url: String, title: String?) =
    startOrSay(
        Intent.createChooser(
            Intent(Intent.ACTION_SEND)
                .setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, url)
                .putExtra(Intent.EXTRA_SUBJECT, title),
            null,
        )
    )

/**
 * Saves a web page to Lion Reader, as sharing it to the app does: in the background, retrying, and
 * saying how it went (as the share dialog does) once it's done. A page that's a feed opens the
 * share dialog to subscribe to it instead. A result that comes once the app is in the background
 * goes to a notification ([SaveNotifications]); asking to post one is a save that can't finish now
 * (offline).
 */
fun Context.saveWebPage(url: String) {
    val app = applicationContext
    fun say(text: String) = Toast.makeText(app, text, Toast.LENGTH_SHORT).show()
    // Signed out, the job fails saying so.
    if (url.length > MAX_LINK_LENGTH) return say("That link is too long to save")
    val workName = SaveWorker.workName(url)
    SaveWorker.watch(workName)
    val work = WorkManager.getInstance(app).getWorkInfoByIdLiveData(SaveWorker.enqueue(app, url))
    say("Saving…")
    if (!isOnline()) findActivity()?.let(SaveNotifications::askPermission)
    work.observeForever(
        object : Observer<WorkInfo?> {
            override fun onChanged(value: WorkInfo?) {
                val output = value?.outputData
                when {
                    value?.state == WorkInfo.State.SUCCEEDED ->
                        say(output?.getString(SaveWorker.TITLE)?.let { "Saved “$it”" } ?: "Saved")
                    value?.state == WorkInfo.State.CANCELLED -> {}
                    value?.state != WorkInfo.State.FAILED -> return
                    output?.getBoolean(SaveWorker.NOTIFIED, false) == true -> {}
                    output?.getBoolean(SaveWorker.FEED, false) == true ->
                        // Android won't start an activity for an app in the background, and
                        // notifications may be off.
                        if (isAppInForeground()) {
                            app.startActivity(
                                ShareActivity.subscribeIntent(app, url)
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            )
                        } else say("That link is a feed. Save it again to subscribe")
                    else ->
                        say(
                            output?.getString(SaveWorker.ERROR)
                                ?: "Lion Reader couldn't save this link"
                        )
                }
                SaveWorker.unwatch(workName)
                work.removeObserver(this)
            }
        }
    )
}

/**
 * Opens where this install updates from: its Play listing if Play installed it, else the GitHub
 * releases (a GitHub APK is signed differently, so Play can't update it).
 */
fun Context.openAppUpdate() {
    val installer =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            packageManager.getInstallSourceInfo(packageName).installingPackageName
        } else {
            @Suppress("DEPRECATION") packageManager.getInstallerPackageName(packageName)
        }
    val url =
        if (installer == PLAY_STORE_PACKAGE) {
            "https://play.google.com/store/apps/details?id=$packageName"
        } else {
            "https://github.com/brendanlong/lion-reader/releases"
        }
    openWebPage(url)
}

private const val PLAY_STORE_PACKAGE = "com.android.vending"

/** The activity this context is, or wraps (Compose's `LocalContext` may be a wrapper). */
private tailrec fun Context.findActivity(): Activity? =
    when (this) {
        is Activity -> this
        is ContextWrapper -> baseContext.findActivity()
        else -> null
    }

fun Context.copyLink(url: String) {
    getSystemService(ClipboardManager::class.java)
        .setPrimaryClip(ClipData.newPlainText("Link", url))
    // Android 13 shows its own confirmation.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
        Toast.makeText(this, "Link copied", Toast.LENGTH_SHORT).show()
    }
}

/** Whether the app has a screen the user can see: only then may it start one. */
internal fun isAppInForeground(): Boolean =
    ActivityManager.RunningAppProcessInfo().also(ActivityManager::getMyMemoryState).importance ==
        ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND

/** No app to handle it (no browser, say) is the user's to know, not a crash. */
private fun Context.startOrSay(intent: Intent) {
    runCatching { startActivity(intent) }
        .onFailure { Toast.makeText(this, "No app can open this link", Toast.LENGTH_SHORT).show() }
}
