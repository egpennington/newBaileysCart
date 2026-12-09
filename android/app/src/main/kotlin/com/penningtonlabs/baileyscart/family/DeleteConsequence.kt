package com.penningtonlabs.baileyscart.family

/**
 * BC-R4b F-1 (PL rules 1-6, register v1.27): what the Delete-account confirmation may say.
 *
 * Personal account deletion is open to every signed-in user; family deletion happens only through
 * the OWNER's own account deletion (the server decides: account.delete acts on the caller only).
 * The explanation is chosen from a FRESH `account.getSession`, fetched when the dialog opens, never
 * from the screen the user happens to be on: a member of one family can own another, and an owner
 * of a family that is closing has no usable family (accessMode NONE) but still owns it. The session
 * lists every family the caller owns (any lifecycle state) as an OWNER entry.
 *
 * When the session can't be confirmed, the explanation states the rule for each case instead of
 * guessing ([DeleteScope.UNKNOWN]); it never claims that no family is affected.
 */
enum class DeleteScope {
    /** The fresh session is still being fetched: no consequence is shown and confirm is disabled. */
    CHECKING,

    /** The caller owns a family: personal deletion plus owner-authorized family closure and deletion. */
    OWNER,

    /** The caller belongs to families but owns none: personal deletion only; the families continue. */
    MEMBER,

    /** The caller has no family at all: personal deletion only. */
    NO_FAMILY,

    /** The session could not be confirmed: the explanation covers every case. */
    UNKNOWN,
}

/** The decision for one confirmation: [ownedFamilyName] is the owned family's name, when known. */
data class DeleteConsequence(
    val scope: DeleteScope,
    val ownedFamilyName: String? = null,
    /** OWNER only: the caller also belongs to families they don't own (they leave those). */
    val alsoMember: Boolean = false,
)

object DeleteConsequences {
    /** From the fresh `account.getSession` answer. Anything but a server answer is [DeleteScope.UNKNOWN]. */
    fun from(session: CallResult<List<SessionFamily>>): DeleteConsequence {
        if (session !is CallResult.Ok) return DeleteConsequence(DeleteScope.UNKNOWN)
        val families = session.value
        val owned = families.firstOrNull { it.role == "OWNER" }
        val others = families.filter { it.role != "OWNER" }
        return when {
            owned != null -> DeleteConsequence(DeleteScope.OWNER, owned.displayName, alsoMember = others.isNotEmpty())
            others.isNotEmpty() -> DeleteConsequence(DeleteScope.MEMBER)
            else -> DeleteConsequence(DeleteScope.NO_FAMILY)
        }
    }

    /** What the dialog says before the password; null while [DeleteScope.CHECKING]. */
    fun text(c: DeleteConsequence): String? = when (c.scope) {
        DeleteScope.CHECKING -> null
        DeleteScope.OWNER -> buildString {
            val family = c.ownedFamilyName ?: "Your family"
            append("You own $family. Deleting your account closes $family for everyone, right away: ")
            append("every invited member loses access, and its list and invitations are deleted. ")
            append("Members keep their own accounts. ")
            if (c.alsoMember) append("You also leave the other families you belong to; they continue without you. ")
            append("Your name and sign-in are deleted, and this phone's copies are removed. This can't be undone.")
        }
        DeleteScope.MEMBER ->
            "You'll leave the families you belong to. They continue, with their lists and other members; " +
                "things you added stay on their lists. Your name and sign-in are deleted, and this phone's copies are removed. " +
                "This can't be undone."
        DeleteScope.NO_FAMILY ->
            "You're not in a family, so only your personal account is deleted: your name and sign-in. " +
                "This can't be undone."
        DeleteScope.UNKNOWN ->
            "We couldn't check your families just now. Deleting your account deletes your name and sign-in. " +
                "If you're a member of a family, you leave it and it continues. " +
                "If you own a family, it is closed for everyone and its list deleted. This can't be undone."
    }

    /** Confirm is enabled only once the explanation is known (never while checking). */
    fun canConfirm(c: DeleteConsequence): Boolean = c.scope != DeleteScope.CHECKING
}
