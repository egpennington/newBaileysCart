package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.core.model.offline.OutboxOperation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-PLAY-READY-01 R1b (AC-1, AC-4, AC-5; PL-PP-WP03-53): joining from a typed, pasted or linked
 * code. The fake backend records every call and holds each reply until the test gives it.
 */
class JoinFlowTest {
    private class FakeBackend : FamilyBackend {
        val calls = ArrayList<String>()
        val previews = ArrayList<(CallResult<InvitePreview>) -> Unit>()
        val accepts = ArrayList<Pair<String, (CallResult<FamilyRef>) -> Unit>>()

        override fun getSession(done: (CallResult<List<SessionFamily>>) -> Unit) = error("unused")
        override fun createFamily(opId: String, displayName: String?, done: (CallResult<FamilyRef>) -> Unit) = error("unused")
        override fun createInvite(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<InviteIssued>) -> Unit) = error("unused")
        override fun setProfile(opId: String, displayName: String, done: (CallResult<String>) -> Unit) = error("unused")
        override fun listMembers(familyId: String, done: (CallResult<List<Member>>) -> Unit) = error("unused")
        override fun send(familyId: String, op: OutboxOperation, done: (CallResult<Long>) -> Unit) = error("unused")
        override fun refreshToken(done: (Boolean) -> Unit) = error("unused")

        override fun previewInvite(code: String, done: (CallResult<InvitePreview>) -> Unit) {
            calls += "preview:$code"
            previews += done
        }

        override fun acceptInvite(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit) {
            calls += "accept:$code:$opId"
            accepts += opId to done
        }
    }

    private val code = "ABCDEFGHJKMNPQRS"
    private val parks = InvitePreview("The Parks", "Mom", 1_000L)
    private val backend = FakeBackend()
    private var verified = true
    private var ops = 0
    private val states = ArrayList<JoinState>()
    private val flow = JoinFlow(
        backend = backend,
        links = InviteLinks("https://join.baileyscart.invalid/join"),
        isVerified = { verified },
        newOpId = { "op-${++ops}" },
        publish = { states += it },
    )

    private fun accepts() = backend.calls.count { it.startsWith("accept:") }

    @Test
    fun aLinkIsOnlyPreviewedAndJoinsOnlyAfterTheJoinTap() {
        flow.offerLink("https://join.baileyscart.invalid/join#ABCD-EFGH-JKMN-PQRS")
        assertEquals(listOf("preview:$code"), backend.calls)
        backend.previews.single()(CallResult.Ok(parks))
        assertEquals(JoinState.Ready(code, parks), flow.state)
        assertEquals("a link must never join by itself", 0, accepts())
        flow.confirmJoin()
        assertEquals(1, accepts())
        backend.accepts.single().second(CallResult.Ok(FamilyRef("famP", 1)))
        assertEquals(JoinState.Joined(FamilyRef("famP", 1)), flow.state)
    }

    @Test
    fun theClipboardIsReadOnlyWhenPasteIsTapped() {
        var reads = 0
        val clipboard = { reads++; "abcd efgh jkmn pqrs" }
        flow.offerLink("https://join.baileyscart.invalid/join#$code")
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        flow.cancel()
        flow.offerCode("ABCD-EFGH-JKMN-PQRS")
        assertEquals("nothing but the Paste tap reads the clipboard", 0, reads)
        flow.pasteTapped(clipboard)
        assertEquals(1, reads)
        assertEquals("preview:$code", backend.calls.last())
    }

    @Test
    fun aPastedLinkIsAlsoOnlyPreviewed() {
        flow.pasteTapped { "Join us: https://join.baileyscart.invalid/join#$code" }
        // A sentence around the link is not a code; only the bare link or code is accepted.
        assertTrue(flow.state is JoinState.Problem)
        flow.pasteTapped { "https://join.baileyscart.invalid/join#$code" }
        assertEquals("preview:$code", backend.calls.last())
        assertEquals(0, accepts())
    }

    @Test
    fun joiningNeedsAVerifiedEmailButPreviewingDoesNot() {
        verified = false
        flow.offerCode(code)
        backend.previews.single()(CallResult.Ok(parks))
        assertEquals("an unverified account sees the preview", JoinState.Ready(code, parks), flow.state)
        flow.confirmJoin()
        assertEquals(JoinState.NeedsVerification(code, parks), flow.state)
        assertEquals(0, accepts())
        verified = true
        flow.confirmJoin()
        assertEquals(1, accepts())
    }

    @Test
    fun everyUnusableInviteGetsTheSameMessage() {
        val messages = HashSet<String>()
        for (reply in listOf(CallResult.Rejected("INVITE_INVALID", false), CallResult.Rejected("NOT_FOUND", false), CallResult.Rejected("FAMILY_FULL", false))) {
            flow.offerCode(code)
            backend.previews.removeAt(0)(reply)
            messages += (flow.state as JoinState.Problem).message
        }
        flow.offerCode(code)
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        backend.accepts.removeAt(0).second(CallResult.Rejected("INVITE_INVALID", false))
        messages += (flow.state as JoinState.Problem).message
        assertEquals(setOf(JoinFlow.INVALID), messages)
    }

    /** BC-ELIG-03 (PL-PP-WP03-112): a late acceptance into a family whose trial has ended. */
    @Test
    fun aTrialEndedFamilyShowsTheApprovedCopyAndIsNotRetried() {
        flow.offerCode(code)
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        backend.accepts.removeAt(0).second(CallResult.Rejected("INVITE_FAMILY_READ_ONLY", false))
        assertEquals(
            "the approved BC-ELIG-03 copy",
            JoinState.Problem(
                "This family can't accept new members right now because its free trial has ended.\n\n" +
                    "This invitation has not affected your eligibility for your own free trial.",
                "This family's trial has ended",
            ),
            flow.state,
        )
        assertEquals("a read-only refusal is never retried automatically", 1, accepts())
        val text = (flow.state as JoinState.Problem).let { it.title + " " + it.message }.lowercase()
        for (banned in listOf("subscri", "purchase", "buy", "upgrade", "ask the family owner for a new", "you are eligible", "you're eligible")) {
            assertTrue("no '$banned' in the refusal copy", !text.contains(banned))
        }
    }

    /** BC-ELIG-03 C-17: a code this build doesn't know (as INVITE_FAMILY_READ_ONLY is to older builds) is the generic, non-retried message. */
    @Test
    fun anUnknownNonRetryableCodeFallsBackToTheGenericMessageWithoutRetry() {
        flow.offerCode(code)
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        backend.accepts.removeAt(0).second(CallResult.Rejected("A_CODE_FROM_A_NEWER_SERVER", false))
        assertEquals(JoinState.Problem(JoinFlow.INVALID, JoinFlow.PROBLEM_TITLE), flow.state)
        assertEquals(1, accepts())
    }

    @Test
    fun aRetriedJoinOfTheSameCodeIsTheSameOperation() {
        flow.offerCode(code)
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        backend.accepts.removeAt(0).second(CallResult.Unreachable)
        flow.offerCode(code)
        backend.previews.removeAt(0)(CallResult.Ok(parks))
        flow.confirmJoin()
        assertEquals(listOf("accept:$code:op-1", "accept:$code:op-1"), backend.calls.filter { it.startsWith("accept:") })
    }

    @Test
    fun notACodeIsRefusedWithoutAnyCall() {
        flow.offerCode("hello")
        flow.offerLink("https://evil.example/join#$code")
        assertEquals(emptyList<String>(), backend.calls)
    }

    @Test
    fun aLateReplyAfterNotNowIsIgnored() {
        flow.offerCode(code)
        flow.cancel()
        backend.previews.single()(CallResult.Ok(parks))
        assertEquals(JoinState.Idle, flow.state)
    }
}
