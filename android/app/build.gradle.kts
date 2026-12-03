plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.compose.compiler)
}

android {
    namespace = "com.penningtonlabs.baileyscart"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        // NONPRODUCTION PLACEHOLDER. The permanent Play applicationId is an open PL decision.
        applicationId = "com.penningtonlabs.baileyscart.wp00placeholder"
        minSdk = libs.versions.minSdk.get().toInt()
        targetSdk = libs.versions.targetSdk.get().toInt()
        versionCode = 1
        versionName = "0.0.0-wp00"
    }

    buildTypes {
        release {
            // No signing config: WP-00 produces unsigned artifacts only (no production signing material).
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
