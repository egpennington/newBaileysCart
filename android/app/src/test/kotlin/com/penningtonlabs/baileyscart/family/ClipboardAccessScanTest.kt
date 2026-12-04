package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * BC-PLAY-READY-01 R1b (AC-5; PL rule: never read the clipboard without a tap): a source guard.
 * The clipboard is read in ClipboardAccess.kt only, and [readClipboardText] is called exactly once:
 * inside the Paste button's onClick, which hands it to the ViewModel's paste action.
 */
class ClipboardAccessScanTest {
    private val sources: List<File> by lazy {
        val root = listOf(File("src/main"), File("app/src/main"), File("android/app/src/main")).first { it.isDirectory }
        root.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
    }

    @Test
    fun onlyClipboardAccessTouchesTheClipboardContents() {
        val readers = sources.filter { f -> f.readText().let { "primaryClip" in it || "getPrimaryClip" in it || "LocalClipboard" in it } }
        assertEquals(listOf("ClipboardAccess.kt"), readers.map { it.name })
    }

    @Test
    fun theReadIsWiredOnlyToThePasteButton() {
        val calls = sources.flatMap { f ->
            f.readLines().withIndex().filter { (_, line) -> "readClipboardText(" in line && "fun readClipboardText(" !in line }.map { f.name to it.value }
        }
        assertEquals("exactly one call site", 1, calls.size)
        val (file, line) = calls.single()
        assertEquals("FamilyScreens.kt", file)
        assertTrue("the read happens in the Paste onClick", line.contains("onClick = { vm.pasteCode { readClipboardText(context) } }") && line.contains("testTag(\"paste\")"))
    }
}
