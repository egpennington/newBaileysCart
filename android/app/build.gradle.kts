import java.io.File
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

// BC-PLAY-READY-01 R3 (PL decision D2, 2026-12-06): OPTIONAL upload signing for release builds.
// Without BC_UPLOAD_SIGNING, release APKs and bundles stay UNSIGNED: FORGE, the repeat build and the
// release checks never see key material. With it, the variable names a properties file OUTSIDE every
// Git worktree that holds only storeFile and keyAlias; the keystore must also be outside every Git
// worktree. The passwords come only from BC_UPLOAD_STORE_PASSWORD and BC_UPLOAD_KEY_PASSWORD, never
// from a file. Any other shape fails the build (docs/BUILD.md, "Play identity and signing").
val uploadSigning: Map<String, String>? = providers.environmentVariable("BC_UPLOAD_SIGNING").orNull?.let { path ->
    fun fail(message: String): Nothing = throw GradleException("BC_UPLOAD_SIGNING: $message")
    fun insideGitWorktree(file: File): Boolean =
        generateSequence(file.canonicalFile.parentFile) { it.parentFile }.any { File(it, ".git").exists() }
    val propertiesFile = File(path)
    if (!propertiesFile.isAbsolute || !propertiesFile.isFile) fail("must be the absolute path of an existing file")
    if (insideGitWorktree(propertiesFile)) fail("the properties file must be outside every Git worktree")
    val properties = Properties().apply { propertiesFile.inputStream().use { load(it) } }
    val unexpected = properties.stringPropertyNames() - setOf("storeFile", "keyAlias")
    if (unexpected.isNotEmpty()) {
        fail("only storeFile and keyAlias are allowed, found ${unexpected.sorted()}; passwords come from environment variables")
    }
    val storeFile = File(properties.getProperty("storeFile") ?: fail("storeFile is missing"))
    if (!storeFile.isAbsolute || !storeFile.isFile) fail("storeFile must be the absolute path of an existing keystore")
    if (insideGitWorktree(storeFile)) fail("the keystore must be outside every Git worktree")
    mapOf(
        "storeFile" to storeFile.path,
        "keyAlias" to (properties.getProperty("keyAlias")?.takeIf { it.isNotBlank() } ?: fail("keyAlias is missing")),
        "storePassword" to (System.getenv("BC_UPLOAD_STORE_PASSWORD")?.takeIf { it.isNotEmpty() } ?: fail("BC_UPLOAD_STORE_PASSWORD is not set")),
        "keyPassword" to (System.getenv("BC_UPLOAD_KEY_PASSWORD")?.takeIf { it.isNotEmpty() } ?: fail("BC_UPLOAD_KEY_PASSWORD is not set")),
    )
}

android {
    namespace = "com.penningtonlabs.baileyscart"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        // BC-PLAY-READY-01 R3 (PL decisions D1 and D6, 2026-12-06): the permanent Play identity. The
        // applicationId can never change after the first Play upload. versionCode goes up by one for
        // every upload. scripts/check-release-bundle.sh pins both shapes (PL-PP-WP03-59).
        applicationId = "com.penningtonlabs.baileyscart"
        minSdk = libs.versions.minSdk.get().toInt()
        targetSdk = libs.versions.targetSdk.get().toInt()
        // R4a (PL P10, 2026-12-07): versionCode 1 / 0.1.0 is on the Play internal track.
        versionCode = 2
        versionName = "0.2.0"
    }

    signingConfigs {
        if (uploadSigning != null) {
            create("upload") {
                storeFile = File(uploadSigning.getValue("storeFile"))
                storePassword = uploadSigning.getValue("storePassword")
                keyAlias = uploadSigning.getValue("keyAlias")
                keyPassword = uploadSigning.getValue("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            // R3: debug builds (emulators only) can never be mistaken for, or replace, the Play copy.
            applicationIdSuffix = ".debug"
        }
        release {
            // Unsigned unless BC_UPLOAD_SIGNING is set (see above). Play App Signing (PL decision D3)
            // re-signs what is uploaded with Google's app-signing key.
            signingConfig = if (uploadSigning != null) signingConfigs.getByName("upload") else null
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = false
    }

    lint {
        abortOnError = true
        warningsAsErrors = true
        checkDependencies = true
        // Versions are deliberately pinned by the version decision record; "newer version"
        // checks need network access and would make the gate nondeterministic.
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "OldTargetApi")
    }
}

kotlin {
    compilerOptions {
        allWarningsAsErrors.set(true)
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":core:model"))
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.activity.compose)

    // BC-PLAY-READY-01 R1a (PL-authorized 2026-12-01; D-11): the family app and its encrypted storage
    // are in the main source set. Release now contains :core:storage, Room, androidx.sqlite, SQLCipher
    // and the Firebase Android SDK (Auth, Firestore). What release must NOT contain (emulator
    // configuration, demo identities, test hooks, the LOCAL DEMO, App Check debug provider, firebase
    // functions/iid/installations/analytics) is enforced by scripts/check-release-isolation.sh
    // (contract v2), which FORGE runs on every FULL build (PL authorization A4).
    // No firebase-functions SDK: it requires firebase-iid, which calls Google's Installations service.
    // Callables are invoked over the callable HTTP protocol instead.
    implementation(project(":core:storage"))
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.auth)
    implementation(libs.firebase.firestore)
    // App Check for the hosted environment only (Play Integrity provider). Debug talks to the
    // emulators, which do not check App Check, and installs no provider (no Google App Check calls).
    releaseImplementation(libs.firebase.appcheck.playintegrity)
    constraints {
        // Keep the transitive versions resolved and checksummed in the PL-approved fetch sessions
        // (2026-11-27; R1a 2026-12-01): without firebase-functions, conflict resolution would otherwise
        // fall back to older okio / kotlin-stdlib-jdk7/8 versions that were never fetched or verified.
        implementation(libs.pin.okio)
        implementation(libs.pin.kotlin.stdlib.jdk7)
        implementation(libs.pin.kotlin.stdlib.jdk8)
        // PR #40 FORGE osv-scanner finding (PL-authorized 2026-11-27): firebase-firestore 27.2.0 ->
        // io.grpc 1.84.0 brings guava 33.6.0-android; R1a extends the pin to every app classpath.
        implementation(libs.pin.guava.android) {
            because("GHSA-xxph-c9ww-hj94 / CVE-2026-102554 against 33.6.0-android (via firebase-firestore -> io.grpc 1.84.0)")
        }
    }

    testImplementation(libs.junit)
}
