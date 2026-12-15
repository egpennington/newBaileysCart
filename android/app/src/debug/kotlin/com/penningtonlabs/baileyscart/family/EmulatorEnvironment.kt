package com.penningtonlabs.baileyscart.family

import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.FirebaseFirestore
import java.net.URL
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong

/** DEBUG builds: the local Firebase Emulator Suite. */
internal fun familyEnvironment(): FamilyEnvironment = EmulatorEnvironment

/**
 * DEBUG source set only (BC-FAMILY-SYNC-01 Step 2; BC-PLAY-READY-01 R1a). The Firebase client,
 * pointed ONLY at the local Emulator Suite. There is no google-services.json, the project ID is the
 * `demo-` emulator project, and the app ID and API key are fixed placeholders that no real Firebase
 * project accepts. Cleartext is allowed only to [HOST] (debug network_security_config.xml).
 *
 * No App Check provider is installed: the emulators do not check App Check, and the Firebase debug
 * provider would call Google's production App Check service. A release build contains none of
 * this (scripts/check-release-isolation.sh).
 */
internal object EmulatorEnvironment : FamilyEnvironment {
    const val PROJECT_ID = "demo-newbaileyscart"

    /** The Android emulator's address for the host machine. */
    const val HOST = "10.0.2.2"
    const val AUTH_PORT = 9099
    const val FIRESTORE_PORT = 8080
    const val FUNCTIONS_PORT = 5001
    private const val REGION = "us-central1"

    /** Logcat tag of the BC-FAMILY-SYNC-01 trace (the D3 harnesses read it). Never in a release build. */
    const val TRACE_TAG = "BCFS-TRACE"

    private val seq = AtomicLong()

    override val banner: String = "FAMILY LIST — EMULATOR ONLY"

    override val appCheckRequired: Boolean = false

    override val configured: Boolean = true

    /**
     * R1b (B1): emulator-only invite links. `.invalid` is a reserved top-level domain (RFC 2606), so
     * no real site can ever serve it; only this build's debug intent filter handles it.
     */
    const val INVITE_HOST = "join.baileyscart.invalid"

    override val inviteLinkBase: String = "https://$INVITE_HOST/join"

    override fun firebaseOptions(): FirebaseOptions = FirebaseOptions.Builder()
        .setProjectId(PROJECT_ID)
        .setApplicationId("1:000000000000:android:0000000000000000")
        .setApiKey("demo-emulator-only-not-a-key")
        .build()

    override fun configure(app: FirebaseApp) {
        DebugClock.load(app.applicationContext)
        FirebaseAuth.getInstance(app).useEmulator(HOST, AUTH_PORT)
        FirebaseFirestore.getInstance(app).useEmulator(HOST, FIRESTORE_PORT)
    }

    override fun callableUrl(name: String): URL = URL("http://$HOST:$FUNCTIONS_PORT/$PROJECT_ID/$REGION/$name")

    override fun appCheckToken(app: FirebaseApp, executor: Executor, done: (String?) -> Unit) = executor.execute { done(null) }

    override fun trace(line: String) {
        Log.i(TRACE_TAG, "seq=${seq.incrementAndGet()} $line")
    }

    /** BC-RET-01 (PL P-5): the device clock plus the journey's simulated offset. Debug builds only. */
    override fun nowMillis(): Long = System.currentTimeMillis() + DebugClock.offsetMillis
}
