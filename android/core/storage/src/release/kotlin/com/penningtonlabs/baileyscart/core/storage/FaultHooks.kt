package com.penningtonlabs.baileyscart.core.storage

/*
 * RELEASE source set (BC-PLAY-READY-01 R1a; closes the TxnHook part of BC-LP3-DEFER-REL (a)).
 * No fault injection exists in release: these holders have no settable hook and do nothing.
 */

/** Release: no write-path hook. */
internal class TxnHooks {
    @Suppress("UNUSED_PARAMETER")
    fun beforeCommit(label: String) = Unit
}

/** Release: no set-aside hook. */
internal class MoveHooks {
    @Suppress("UNUSED_PARAMETER")
    fun moved(fileName: String) = Unit
}
