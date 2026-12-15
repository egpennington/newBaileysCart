package com.penningtonlabs.baileyscart.family

import android.content.Context
import java.io.File

/**
 * DEBUG source set only (BC-RET-01, PL P-5): simulated time for the Operation Packraft D3 journey. The
 * emulator images can't have their clocks set, so the journey writes a millisecond offset to
 * [FILE_NAME] in the app's private files (adb `run-as`) and restarts the app; the offset is read once per
 * process. A release build contains none of this: scripts/check-release-isolation.sh fails on this class
 * and on [FILE_NAME] (NC-279 detector).
 */
internal object DebugClock {
    const val FILE_NAME = "bc_debug_clock_offset_ms"

    @Volatile
    var offsetMillis: Long = 0L
        private set

    fun load(context: Context) {
        offsetMillis = try {
            File(context.filesDir, FILE_NAME).takeIf { it.isFile }?.readText()?.trim()?.toLongOrNull() ?: 0L
        } catch (_: Exception) {
            0L
        }
        if (offsetMillis != 0L) EmulatorEnvironment.trace("op=DEBUG_CLOCK offsetMs=$offsetMillis")
    }
}
