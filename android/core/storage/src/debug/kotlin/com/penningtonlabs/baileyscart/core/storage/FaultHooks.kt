package com.penningtonlabs.baileyscart.core.storage

/*
 * DEBUG source set only (BC-PLAY-READY-01 R1a; closes the TxnHook part of BC-LP3-DEFER-REL (a)).
 * Crash and fault injection for this module's instrumented tests. The release source set has
 * no-op versions of [TxnHooks] and [MoveHooks] with no settable hook, so no release write path can
 * be intercepted (scripts/check-release-isolation.sh rejects TxnHook in a release build).
 */

/** Test-only crash/fault injection point inside a write transaction. */
internal fun interface TxnHook {
    fun beforeCommit(label: String)
}

/** Holder for one store's [TxnHook]; a no-op until a test sets [hook]. */
internal class TxnHooks {
    @Volatile var hook: TxnHook = TxnHook { }

    fun beforeCommit(label: String) = hook.beforeCommit(label)
}

/** Test-only crash injection between the file moves of a set-aside. */
internal class MoveHooks {
    @Volatile var afterMove: (fileName: String) -> Unit = { }

    fun moved(fileName: String) = afterMove(fileName)
}
