package com.penningtonlabs.baileyscart.core.storage

/**
 * Synthetic, test-only "verified" session. Only fictional `demo-` identities are accepted; a real UID
 * can never enter through it. toString() is redacted.
 *
 * DEBUG source set only (BC-PLAY-READY-01 R1a, D-11): release builds of this module do not contain
 * this class (scripts/check-release-isolation.sh). Production stores use [DerivedStoreIdentity].
 */
class FakeVerifiedSession(uid: String) : VerifiedSession(demoOnly(uid)) {
    override fun toString(): String = "FakeVerifiedSession(<redacted>)"
}

private fun demoOnly(uid: String): String {
    require(uid.startsWith("demo-") && uid.length in 6..64 && uid.all { it.isLetterOrDigit() || it == '-' }) {
        "spike accepts fictional demo- identities only"
    }
    return uid
}
