package com.penningtonlabs.baileyscart.family

import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import java.net.URL
import java.util.concurrent.Executor

/** RELEASE builds: the hosted Firebase project. */
internal fun familyEnvironment(): FamilyEnvironment = HostedEnvironment

/** The approved hosted project's client values (not secrets; protected by API-key restriction and App Check). */
internal data class HostedConfig(val projectId: String, val applicationId: String, val apiKey: String, val region: String)

/**
 * RELEASE source set (BC-PLAY-READY-01 R1a). The hosted environment: HTTPS callables, the platform's
 * default certificate validation, and App Check with the Play Integrity provider on every callable.
 *
 * BC-PLAY-READY-01 R4b (register v1.26, console step 10, 2026-12-09): [config] names the approved
 * project. These values are public client identifiers, not secrets: the API key is restricted in
 * Google Cloud to this package with the three Play app-signing SHA-1s and to four APIs, and every
 * callable requires App Check (Play Integrity). They must equal config/hosted-firebase.json, which
 * scripts/check-no-real-firebase.sh and FORGE enforce; the API key may appear only in this file.
 * Nothing is deployed yet: until the backend is, callables fail and the app shows the error.
 */
internal object HostedEnvironment : FamilyEnvironment {
    private const val NOT_CONFIGURED = "No hosted Firebase project is configured for this build."

    private val config: HostedConfig? = HostedConfig(
        projectId = "penningtonlabs-baileyscart",
        applicationId = "1:76152746538:android:b4396a1a04c5caf0818953",
        apiKey = "AIzaSyCXmW-CiF-x8jbT3c4hzLy-4-mkRFVP_MU",
        region = "us-central1",
    )

    /** For release unit tests only. */
    internal val hostedConfig: HostedConfig? get() = config

    override val banner: String = ""

    override val appCheckRequired: Boolean = true

    /** R1b (B2): without [config] the app shows "service unavailable" and makes no call. R4b sets it. */
    override val configured: Boolean get() = config != null

    /** R4b (P7): invite links on the canonical domain; the code travels in the fragment (B1). The
     *  release App Links filter (src/release/AndroidManifest.xml) verifies against assetlinks.json. */
    override val inviteLinkBase: String? = "https://baileyscart.com/join"

    private fun configured(): HostedConfig = config ?: throw EnvironmentUnavailableException(NOT_CONFIGURED)

    override fun firebaseOptions(): FirebaseOptions {
        val c = configured()
        return FirebaseOptions.Builder()
            .setProjectId(c.projectId)
            .setApplicationId(c.applicationId)
            .setApiKey(c.apiKey)
            .build()
    }

    override fun configure(app: FirebaseApp) {
        FirebaseAppCheck.getInstance(app).installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance())
    }

    override fun callableUrl(name: String): URL {
        val c = configured()
        return URL("https://${c.region}-${c.projectId}.cloudfunctions.net/$name")
    }

    override fun appCheckToken(app: FirebaseApp, executor: Executor, done: (String?) -> Unit) {
        FirebaseAppCheck.getInstance(app).getAppCheckToken(false).addOnCompleteListener(executor) { t ->
            done(if (t.isSuccessful) t.result?.token?.takeIf { it.isNotEmpty() } else null)
        }
    }

    override fun trace(line: String) = Unit
}
