package com.penningtonlabs.baileyscart.family

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreSettings
import com.google.firebase.firestore.MemoryCacheSettings
import java.net.URL
import java.util.concurrent.Executor

/**
 * BC-PLAY-READY-01 R1a: everything that differs between the emulator build and a hosted build.
 * Each build type's source set provides exactly one implementation through `familyEnvironment()`
 * (debug: the local Emulator Suite; release: the hosted project, which is not configured yet).
 * Shared code never names an emulator host, a project ID or an App Check provider, so a release
 * build cannot reach the emulators (scripts/check-release-isolation.sh).
 */
interface FamilyEnvironment {
    /** A label above the family screens. Empty in customer builds. */
    val banner: String

    /** True when every callable must carry an App Check token (hosted). Without one nothing is sent. */
    val appCheckRequired: Boolean

    /**
     * R1b (PL decision B2): false when this build has no usable backend. The app then shows a
     * service-unavailable screen and never creates a FirebaseApp or makes a network call.
     */
    val configured: Boolean

    /** R1b (PL decision B1): the invite-link base (`https://<host>/join`), or null when links are not offered. */
    val inviteLinkBase: String?

    /** Options for the app's own named FirebaseApp. Throws [EnvironmentUnavailableException] when not configured. */
    fun firebaseOptions(): FirebaseOptions

    /** Once, right after the FirebaseApp is created and before any use: emulator connections or App Check. */
    fun configure(app: FirebaseApp)

    /** The URL of one callable. Throws [EnvironmentUnavailableException] when not configured. */
    fun callableUrl(name: String): URL

    /** An App Check token for a callable, or null when none is available. [done] runs on [executor]. */
    fun appCheckToken(app: FirebaseApp, executor: Executor, done: (String?) -> Unit)

    /** Diagnostic trace (outcome classes only; never list contents, names, emails, tokens or uids). */
    fun trace(line: String)

    /**
     * BC-RET-01: the wall clock that stamps and ages offline operations (Operation Packraft). Customer
     * builds use the device clock unchanged. Only the debug emulator environment may shift it, for the
     * D3 journey (PL P-5); scripts/check-release-isolation.sh proves that code is absent from release.
     */
    fun nowMillis(): Long = System.currentTimeMillis()
}

/** The build has no usable backend (for example a hosted build before a project is approved). Fail closed. */
class EnvironmentUnavailableException(message: String) : IllegalStateException(message)

/**
 * The app's one named FirebaseApp (never the default app; the manifest removes FirebaseInitProvider).
 * Rev 2 section 5: the Firestore cache is memory-only in every build, so SQLCipher stays the only
 * persistent copy.
 */
internal object FamilyFirebase {
    private const val APP_NAME = "bc-family"

    @Volatile private var app: FirebaseApp? = null

    val environment: FamilyEnvironment get() = familyEnvironment()

    @Synchronized
    fun app(context: Context): FirebaseApp {
        app?.let { return it }
        val env = environment
        val options = env.firebaseOptions() // throws before anything is initialized when not configured
        val created = FirebaseApp.initializeApp(context.applicationContext, options, APP_NAME)
        env.configure(created)
        FirebaseFirestore.getInstance(created).firestoreSettings = FirebaseFirestoreSettings.Builder()
            .setLocalCacheSettings(MemoryCacheSettings.newBuilder().build())
            .build()
        app = created
        return created
    }
}
