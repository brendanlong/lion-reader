package com.lionreader.app.share

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.lifecycle.AndroidViewModel
import com.lionreader.app.SyncScheduler
import com.lionreader.app.graph
import com.lionreader.shared.account.FeedSubscriber
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * The share dialog's [FeedSubscriber], once what was shared turns out to be a feed: a view model,
 * so a rotation neither previews the feed again nor subscribes twice. It runs in the app's scope,
 * so a subscribe the user confirmed finishes if they close the dialog.
 */
class SubscribeModel(application: Application) : AndroidViewModel(application) {
    private val _subscriber = MutableStateFlow<FeedSubscriber?>(null)
    val subscriber: StateFlow<FeedSubscriber?> = _subscriber

    /** Starts subscribing to [url]; only the first call counts. */
    fun start(url: String) {
        if (_subscriber.value != null) return
        val app = getApplication<Application>()
        val accounts = app.graph.accounts
        _subscriber.value =
            FeedSubscriber(
                url,
                accounts.connection.value,
                accounts.account.value?.reader,
                app.graph.appScope,
                isOnline = app::isOnline,
            ) {
                SyncScheduler.syncNow(app)
            }
    }
}

/** Whether the device has a network that reaches the internet. */
fun Context.isOnline(): Boolean {
    val connectivity = getSystemService(ConnectivityManager::class.java)
    return connectivity
        .getNetworkCapabilities(connectivity.activeNetwork)
        ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
}
