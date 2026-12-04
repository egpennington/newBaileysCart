package com.penningtonlabs.baileyscart.family

import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.material3.MaterialTheme
import androidx.lifecycle.ViewModelProvider

/**
 * The family app (BC-FAMILY-SYNC-01 Step 2; BC-PLAY-READY-01 R1a: main source set).
 *
 * R1b (PL decision B2): this is the app's launcher in every build. When the build's environment is
 * not [FamilyEnvironment.configured] (release until a hosted project is approved), it shows a
 * service-unavailable screen and creates nothing: no ViewModel, no FirebaseApp, no network callback.
 *
 * R1b (PL decision B1): an invite link (`https://<host>/join#<code>`, debug intent filter only) is
 * handed to the ViewModel, which only ever previews it; joining needs an explicit tap.
 *
 * Rev 2 section 5: listeners and the Firestore network are on only between onStart and onStop.
 * The network callback is registered for the same window, so nothing runs in the background.
 */
class FamilySyncActivity : ComponentActivity() {
    private var vm: FamilyViewModel? = null
    private var callback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!FamilyFirebase.environment.configured) {
            FamilySyncRuntime.trace("op=SERVICE_UNAVAILABLE")
            setContent { MaterialTheme { ServiceUnavailableScreen() } }
            return
        }
        val model = ViewModelProvider(this)[FamilyViewModel::class.java]
        vm = model
        setContent { MaterialTheme { FamilyHost(model) } }
        // A link that started the activity (not on re-creation after rotation: it was handled then).
        if (savedInstanceState == null) handleLink(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleLink(intent)
    }

    private fun handleLink(intent: Intent?) {
        val model = vm ?: return
        if (intent?.action != Intent.ACTION_VIEW) return
        val link = intent.dataString ?: return
        // Outcome class only: never the link or the code.
        FamilySyncRuntime.trace("op=INVITE_LINK received=true")
        model.offerLink(link)
    }

    override fun onStart() {
        super.onStart()
        val model = vm ?: return
        FamilySyncRuntime.trace("op=ACTIVITY_START")
        model.onVisible()
        val cm = getSystemService(ConnectivityManager::class.java)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = runOnUiThread { model.onNetwork(true) }

            override fun onLost(network: Network) = runOnUiThread { model.onNetwork(false) }
        }
        cm.registerDefaultNetworkCallback(cb)
        callback = cb
    }

    override fun onStop() {
        val model = vm
        if (model != null) {
            callback?.let { runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it) } }
            callback = null
            model.onHidden()
            FamilySyncRuntime.trace("op=ACTIVITY_STOP")
        }
        super.onStop()
    }
}
