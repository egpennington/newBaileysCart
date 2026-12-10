package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-R4b F-1 (PL-PP-WP03-71; PL rules 1-6, register v1.27): the Delete-account confirmation explains
 * personal deletion and owner-authorized family deletion from a fresh session, and never describes
 * consequences it can't confirm. NC-209 (wording) detectors.
 */
class DeleteConsequenceTest {
    private fun fam(id: String, role: String, access: String = "FULL", name: String? = null) = SessionFamily(id, role, access, name)

    @Test
    fun ownerOfAnActiveFamilyIsWarnedThatTheFamilyClosesAndMembersLoseAccess() {
        val c = DeleteConsequences.from(CallResult.Ok(listOf(fam("F", "OWNER", name = "The Parks"))))
        assertEquals(DeleteConsequence(DeleteScope.OWNER, "The Parks", alsoMember = false), c)
        val t = DeleteConsequences.text(c)!!
        assertTrue(t, t.contains("closes The Parks for everyone"))
        assertTrue(t, t.contains("every invited member loses access"))
        assertTrue(t, t.contains("Members keep their own accounts"))
        assertFalse(t, t.contains("other families"))
    }

    @Test
    fun aMemberWhoAlsoOwnsAnotherFamilyIsAnOwner() {
        // The screen may show the family where they are a member; the owned one still closes.
        val c = DeleteConsequences.from(CallResult.Ok(listOf(fam("M", "MEMBER", name = "Grandma's"), fam("F", "OWNER", name = "The Parks"))))
        assertEquals(DeleteScope.OWNER, c.scope)
        assertEquals("The Parks", c.ownedFamilyName)
        assertTrue(c.alsoMember)
        assertTrue(DeleteConsequences.text(c)!!.contains("You also leave the other families"))
    }

    @Test
    fun anOwnerWhoseFamilyIsClosingHasNoUsableFamilyButIsStillAnOwner() {
        val c = DeleteConsequences.from(CallResult.Ok(listOf(fam("F", "OWNER", access = "NONE"))))
        assertEquals(DeleteScope.OWNER, c.scope)
        assertTrue(DeleteConsequences.text(c)!!.startsWith("You own Your family."))
    }

    @Test
    fun aMemberIsToldTheFamiliesContinue() {
        val c = DeleteConsequences.from(CallResult.Ok(listOf(fam("F", "MEMBER"), fam("H", "MEMBER", access = "READ_ONLY"))))
        assertEquals(DeleteConsequence(DeleteScope.MEMBER), c)
        val t = DeleteConsequences.text(c)!!
        assertTrue(t, t.contains("They continue, with their lists and other members"))
        assertFalse(t, t.contains("closes"))
    }

    @Test
    fun noFamilyMeansPersonalAccountOnly() {
        val c = DeleteConsequences.from(CallResult.Ok(emptyList()))
        assertEquals(DeleteConsequence(DeleteScope.NO_FAMILY), c)
        assertTrue(DeleteConsequences.text(c)!!.contains("only your personal account is deleted"))
    }

    @Test
    fun withoutAServerAnswerTheTextStatesEveryCaseAndClaimsNothing() {
        for (r in listOf(CallResult.Unreachable, CallResult.Unauthenticated, CallResult.Rejected("INTERNAL", retryable = false))) {
            val c = DeleteConsequences.from(r)
            assertEquals(DeleteScope.UNKNOWN, c.scope)
            val t = DeleteConsequences.text(c)!!
            assertTrue(t, t.contains("If you own a family, it is closed for everyone"))
            assertTrue(t, t.contains("If you're a member of a family, you leave it and it continues"))
            assertFalse(t, t.contains("only your personal account"))
            assertTrue(DeleteConsequences.canConfirm(c))
        }
    }

    @Test
    fun whileCheckingNothingIsClaimedAndConfirmIsDisabled() {
        val c = DeleteConsequence(DeleteScope.CHECKING)
        assertNull(DeleteConsequences.text(c))
        assertFalse(DeleteConsequences.canConfirm(c))
    }

    @Test
    fun everyKnownScopeHasAnExplanationAndCanBeConfirmed() {
        for (s in DeleteScope.entries.filter { it != DeleteScope.CHECKING }) {
            val c = DeleteConsequence(s)
            assertNotNull(s.name, DeleteConsequences.text(c))
            assertTrue(s.name, DeleteConsequences.canConfirm(c))
            assertTrue(s.name, DeleteConsequences.text(c)!!.contains("This can't be undone."))
        }
    }
}
