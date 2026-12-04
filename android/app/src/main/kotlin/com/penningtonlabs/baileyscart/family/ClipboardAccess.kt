package com.penningtonlabs.baileyscart.family

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context

/*
 * BC-PLAY-READY-01 R1b (AC-5; PL rule: the clipboard is never read without a tap). The ONLY place
 * the app reads or writes the clipboard. [readClipboardText] is called from the Paste button's
 * onClick alone (FamilyScreens.kt); ClipboardAccessScanTest fails the build if the clipboard is
 * read anywhere else or if the read is wired to anything but that button.
 */

/** Reads the clipboard text. Call ONLY from the Paste button's click handler. */
internal fun readClipboardText(context: Context): String? {
    val cm = context.getSystemService(ClipboardManager::class.java) ?: return null
    val clip = cm.primaryClip ?: return null
    if (clip.itemCount == 0) return null
    return clip.getItemAt(0).coerceToText(context)?.toString()
}

/** "Copy code" on the owner's invite page (writing is not reading). */
internal fun copyToClipboard(context: Context, label: String, text: String) {
    context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText(label, text))
}
