package com.penningtonlabs.baileyscart.family

/** BC-PLAY-READY-01 R1b: where joining a family stands. */
sealed interface JoinState {
    data object Idle : JoinState

    /** `invites.preview` is running for [code]. */
    data class Checking(val code: String) : JoinState

    /** "Join The Parks? (invited by Mom)": waits for an explicit Join tap. */
    data class Ready(val code: String, val preview: InvitePreview) : JoinState

    /** Join was tapped, but this account's email is not verified yet (AC-1: verify at join). */
    data class NeedsVerification(val code: String, val preview: InvitePreview) : JoinState

    data class Joining(val code: String, val preview: InvitePreview) : JoinState

    data class Joined(val family: FamilyRef) : JoinState

    /** [title] is the dialog heading; most problems share [JoinFlow.PROBLEM_TITLE]. */
    data class Problem(val message: String, val title: String = JoinFlow.PROBLEM_TITLE) : JoinState
}

/**
 * BC-PLAY-READY-01 R1b (AC-1, AC-4, AC-5): joining a family from a typed, pasted or linked code.
 * Pure Kotlin; confined to the caller's thread (the backend delivers callbacks there).
 *
 *  - A code from any source is only ever PREVIEWED ([offerCode], [offerLink]); `invites.accept` is
 *    called only from [confirmJoin], after the preview, on an explicit tap. A link never joins.
 *  - The clipboard is read only inside [pasteTapped], which the UI calls from the Paste button
 *    (the PL rule: never read the clipboard without a tap).
 *  - Every unusable code gets the same neutral message (unknown, used, expired, stale or full).
 *  - A verified email is required at join, not to preview: [confirmJoin] stops at
 *    [JoinState.NeedsVerification] until [isVerified] holds.
 */
class JoinFlow(
    private val backend: FamilyBackend,
    private val links: InviteLinks?,
    private val isVerified: () -> Boolean,
    private val newOpId: () -> String,
    private val publish: (JoinState) -> Unit,
) {
    var state: JoinState = JoinState.Idle
        private set

    /** Reused while the same code is retried, so a retried join is the same operation (idempotency). */
    private var pendingAccept: Pair<String, String>? = null
    private var generation = 0

    /** A typed code, or a whole invite link typed into the code field. */
    fun offerCode(raw: String) {
        val code = links?.codeFrom(raw.trim()) ?: InviteCodes.normalize(raw)
        if (code == null) {
            set(JoinState.Problem(NOT_A_CODE))
            return
        }
        preview(code)
    }

    /** An invite link that opened the app. Only previewed. */
    fun offerLink(link: String) {
        val code = links?.codeFrom(link)
        if (code == null) {
            set(JoinState.Problem(INVALID))
            return
        }
        preview(code)
    }

    /** The Paste button. [read] reads the clipboard; it is called here and nowhere else. */
    fun pasteTapped(read: () -> String?) {
        val text = read()
        if (text.isNullOrBlank()) {
            set(JoinState.Problem(NOTHING_TO_PASTE))
            return
        }
        offerCode(text)
    }

    /** The Join button on the preview (or "I've verified" after [JoinState.NeedsVerification]). */
    fun confirmJoin() {
        val (code, preview) = when (val s = state) {
            is JoinState.Ready -> s.code to s.preview
            is JoinState.NeedsVerification -> s.code to s.preview
            else -> return
        }
        if (!isVerified()) {
            set(JoinState.NeedsVerification(code, preview))
            return
        }
        val pending = pendingAccept
        val opId = if (pending != null && pending.first == code) pending.second else newOpId()
        pendingAccept = code to opId
        set(JoinState.Joining(code, preview))
        val gen = generation
        backend.acceptInvite(opId, code) { r ->
            if (gen != generation) return@acceptInvite
            when (r) {
                is CallResult.Ok -> {
                    pendingAccept = null
                    set(JoinState.Joined(r.value))
                }
                is CallResult.Rejected -> when (r.code) {
                    "EMAIL_VERIFICATION_REQUIRED" -> set(JoinState.NeedsVerification(code, preview))
                    "ALREADY_MEMBER" -> set(JoinState.Problem(ALREADY_MEMBER))
                    // BC-ELIG-03 §9: the family's trial has ended; nothing was joined and nothing was
                    // recorded against this account. Not retried (non-retryable); no purchase offer.
                    "INVITE_FAMILY_READ_ONLY" -> set(JoinState.Problem(TRIAL_ENDED, TRIAL_ENDED_TITLE))
                    "RATE_LIMITED" -> set(JoinState.Problem(RATE_LIMITED))
                    else -> set(JoinState.Problem(if (r.retryable) UNREACHABLE else INVALID))
                }
                CallResult.Unauthenticated, CallResult.Unreachable -> set(JoinState.Problem(UNREACHABLE))
            }
        }
    }

    /** "Not now", or leaving the join screen. A late reply is ignored. */
    fun cancel() {
        generation++
        set(JoinState.Idle)
    }

    private fun preview(code: String) {
        val gen = ++generation
        set(JoinState.Checking(code))
        backend.previewInvite(code) { r ->
            if (gen != generation) return@previewInvite
            set(
                when (r) {
                    is CallResult.Ok -> JoinState.Ready(code, r.value)
                    is CallResult.Rejected -> JoinState.Problem(if (r.code == "RATE_LIMITED") RATE_LIMITED else if (r.retryable) UNREACHABLE else INVALID)
                    CallResult.Unauthenticated, CallResult.Unreachable -> JoinState.Problem(UNREACHABLE)
                },
            )
        }
    }

    private fun set(next: JoinState) {
        state = next
        publish(next)
    }

    companion object {
        const val PROBLEM_TITLE = "Can't use this invite"

        /** BC-ELIG-03 §9, approved copy (heading and message). */
        const val TRIAL_ENDED_TITLE = "This family's trial has ended"
        const val TRIAL_ENDED = "This family can't accept new members right now because its free trial has ended.\n\n" +
            "This invitation has not affected your eligibility for your own free trial."

        /** AC-4: one message for every unusable invite. */
        const val INVALID = "This invite can't be used. Ask the family owner for a new one."
        const val NOT_A_CODE = "That isn't an invite code. Codes look like ABCD-EFGH-JKMN-PQRS."
        const val NOTHING_TO_PASTE = "There's no text to paste."
        const val ALREADY_MEMBER = "You're already in this family."
        const val RATE_LIMITED = "Too many tries. Wait a while, then try again."
        const val UNREACHABLE = "Can't reach the service. Check your connection and try again."
    }
}
