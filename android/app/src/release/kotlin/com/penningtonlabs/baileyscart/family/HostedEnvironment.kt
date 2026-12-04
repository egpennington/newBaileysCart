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
 * NO HOSTED PROJECT IS APPROVED YET (Gate C closed; PL authorization A3 is needed). [config] is
 * therefore null and every entry point throws [EnvironmentUnavailableException] before Firebase is
 * initialized or any request is made. R4 sets [config] to the approved closed-test project.
 */
internal object HostedEnvironment : FamilyEnvironment {
    private const val NOT_CONFIGURED = "No hosted Firebase project is configured for this build."

    private val config: HostedConfig? = null

    override val banner: String = ""

    override val appCheckRequired: Boolean = true

    /** R1b (B2): false until R4 sets [config]; the app then shows "service unavailable" and makes no call. */
    override val configured: Boolean get() = config != null

    /** No invite links until the hosted domain and its fallback page exist (R4). Codes still work. */
    override val inviteLinkBase: String? = null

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
