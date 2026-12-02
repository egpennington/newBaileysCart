package com.penningtonlabs.baileyscart.core.storage

import java.security.MessageDigest

/**
 * The identity a store is keyed from (BC-PLAY-READY-01 R1a, D-11). [KeyManager] turns it into an
 * HMAC [AccountTag], which is the only form that reaches a file name or a Keystore alias. Only this
 * module can subclass it:
 *  - [DerivedStoreIdentity] (production): derived from an authenticated account and a family;
 *  - FakeVerifiedSession: fictional `demo-` identities, in this module's DEBUG source set only
 *    (module tests and the debug LOCAL DEMO). Release builds do not contain it.
 * toString() is redacted.
 */
abstract class VerifiedSession internal constructor(internal val uid: String) {
    override fun toString(): String = "VerifiedSession(<redacted>)"
}

/**
 * D-11 (PL-approved 2026-12-01): one store per (account, family). The value is
 * `fs1-` + the first 40 hex characters of SHA-256("bc-fs-v1|<uid>|<familyId>"), so neither raw
 * identifier is kept, and the KeyManager HMAC tag is derived from this value, not from the raw ID.
 * The caller must only construct it for an authenticated account with a verified email
 * (enforced in the app's store gate, which owns the authentication state).
 */
class DerivedStoreIdentity private constructor(value: String) : VerifiedSession(value) {
    override fun toString(): String = "DerivedStoreIdentity(<redacted>)"

    companion object {
        /** Firebase Auth UIDs and Firestore auto IDs: letters, digits, '-' and '_' only. No separator can be smuggled in. */
        private val ID = Regex("^[A-Za-z0-9_-]{1,128}$")

        /** Null (fail closed) for a blank or malformed identifier. */
        fun forAccountFamily(uid: String, familyId: String): DerivedStoreIdentity? {
            if (!ID.matches(uid) || !ID.matches(familyId)) return null
            val digest = MessageDigest.getInstance("SHA-256").digest("bc-fs-v1|$uid|$familyId".toByteArray(Charsets.UTF_8))
            return DerivedStoreIdentity("fs1-" + digest.take(20).joinToString("") { "%02x".format(it) })
        }
    }
}
