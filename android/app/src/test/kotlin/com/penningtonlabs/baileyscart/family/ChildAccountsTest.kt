package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** WP-A family participation Slice 2: the pure parts of registration, child setup and parental management. */
class ChildAccountsTest {
    // Built from pieces so this test file itself never contains the strings scripts/check-no-client-signup.mjs
    // refuses (the guard scans every Android source set, tests included).
    private val FORBIDDEN = Regex(listOf("\\bcreateUser" + "WithEmailAndPassword\\b", "\\bsignIn" + "Anonymously\\b", "accounts:" + "signUp").joinToString("|"))

    @Test
    fun `date of birth must be a real calendar date and carries no age logic`() {
        assertEquals("2008-12-22", ChildAccounts.dateOfBirth("22", "12", "2008"))
        assertEquals("2014-03-05", ChildAccounts.dateOfBirth("5", "3", "2014"))
        assertEquals("2008-02-29", ChildAccounts.dateOfBirth("29", "2", "2008"))
        for ((d, m, y) in listOf(Triple("29", "2", "2007"), Triple("31", "4", "2010"), Triple("0", "1", "2010"), Triple("1", "13", "2010"), Triple("1", "1", "10"), Triple("x", "1", "2010"), Triple("", "", ""))) {
            assertNull("$d/$m/$y", ChildAccounts.dateOfBirth(d, m, y))
        }
        // The app never judges age: a date that makes someone 10 is still a valid input (the server decides).
        assertEquals("2016-06-01", ChildAccounts.dateOfBirth("1", "6", "2016"))
    }

    @Test
    fun `email and password checks match the server rules`() {
        assertTrue(ChildAccounts.validEmail(" Parent+Maya@Example.com "))
        assertFalse(ChildAccounts.validEmail("not an email"))
        assertTrue(ChildAccounts.validPassword("12345678"))
        assertFalse(ChildAccounts.validPassword("1234567"))
        assertFalse(ChildAccounts.validPassword("x".repeat(129)))
    }

    @Test
    fun `the session child block is parsed only when present`() {
        assertNull(ChildAccounts.parseChild(mapOf("joinedFamilies" to emptyList<Any>())))
        assertEquals(ChildSelf("TEEN_13_17", "Maya", "PENDING_VERIFICATION"), ChildAccounts.parseChild(mapOf("child" to mapOf("ageGroup" to "TEEN_13_17", "name" to "Maya", "membership" to "PENDING_VERIFICATION"))))
        assertEquals("NONE", ChildAccounts.parseChild(mapOf("child" to mapOf("ageGroup" to "CHILD_11_12")))?.membership)
        assertEquals("TEEN_13_17", parseSession(mapOf("joinedFamilies" to emptyList<Any>(), "child" to mapOf("ageGroup" to "TEEN_13_17"))).child?.ageGroup)
        assertNull(parseSession(mapOf("joinedFamilies" to emptyList<Any>())).child)
    }

    @Test
    fun `children list and setup codes parse, and the guardian actions follow the Slice 1 rules`() {
        val rows = ChildAccounts.parseChildren(
            mapOf(
                "children" to listOf(
                    mapOf("childRef" to "a", "childName" to "Sam", "ageGroup" to "CHILD_11_12", "consentState" to "GRANTED", "membershipState" to null, "codeState" to "ISSUED"),
                    mapOf("childRef" to "b", "childName" to "Maya", "ageGroup" to "TEEN_13_17", "consentState" to "GRANTED", "membershipState" to "ACTIVE", "codeState" to "ACTIVE"),
                    mapOf("childRef" to "c", "childName" to "Lee", "ageGroup" to "CHILD_11_12", "consentState" to "PENDING_VERIFICATION"),
                    mapOf("childRef" to "d", "childName" to "Ann", "ageGroup" to "CHILD_11_12", "consentState" to "WITHDRAWN"),
                ),
            ),
        )
        assertEquals(listOf("Waiting for setup", "In the family", "Waiting for permission", "Access removed"), rows.map(ChildCopy::status))
        assertEquals(listOf(true, false, false, false), rows.map { it.canIssueCode })
        assertEquals(listOf(true, true, true, false), rows.map { it.canRemove })
        assertEquals(listOf(true, false, false, false), rows.map { it.canDelete }) // teens: legal L-6 (Slice 1 D4)
        val code = ChildAccounts.parseCode(mapOf("childRef" to "a", "consentState" to "GRANTED", "code" to "ABCDEFGHJKMNPQRS", "codeExpiresAt" to "2026-12-24T12:00:00.000Z"), ::instantMillis)
        assertEquals("ABCDEFGHJKMNPQRS", code?.code)
        assertTrue((code?.expiresAtMillis ?: 0) > 0)
    }

    @Test
    fun `refusals map to the approved outcomes`() {
        assertEquals(ChildAccounts.RegisterOutcome.JoinYourFamily, ChildAccounts.registerRefusal("AGE_REQUIREMENT_NOT_MET"))
        assertEquals(ChildAccounts.RegisterOutcome.Message(ChildCopy.RATE_LIMITED), ChildAccounts.registerRefusal("RATE_LIMITED"))
        assertEquals(ChildCopy.SETUP_INVALID, ChildAccounts.redeemRefusal("SETUP_CODE_INVALID"))
        assertEquals("ABCDEFGHJKMNPQRS", ChildAccounts.normalizeCode("abcd-efgh jkmn-pqrs"))
    }

    @Test
    fun `the copy is simple and welcoming, with no legal jargon`() {
        assertEquals("Join your family!", ChildCopy.JOIN_TITLE)
        val all = listOf(ChildCopy.JOIN_BODY, ChildCopy.SETUP_BODY, ChildCopy.EXPLANATION, ChildCopy.declaration("Maya"), ChildCopy.CHILD_NO_FAMILY_BODY).joinToString(" ")
        for (jargon in listOf("COPPA", "verifiable", "pursuant", "hereby", "consent", "18", "minor")) assertFalse(jargon, all.contains(jargon, ignoreCase = true))
        assertFalse("the age screen gives no hint of a threshold", ChildCopy.DOB_LABEL.contains("18") || ChildCopy.DOB_INVALID.contains("old"))
    }

    @Test
    fun `CM-WPA-SLICE2-REVIEW-01 copy matches implemented behaviour`() {
        assertEquals("Please enter a valid date of birth.", ChildCopy.DOB_INVALID)
        assertFalse("no suggestion that Bailey's Cart keeps passwords", Regex("keeps[^.]*password").containsMatchIn(ChildCopy.EXPLANATION))
        assertEquals(
            "Bailey's Cart uses your child's name, email address and the items they add to help your family shop together. " +
                "Our sign-in service securely manages their password.\n\n" +
                "You can manage your child's access to your family's shopping list.",
            ChildCopy.EXPLANATION,
        ) // PL-approved verbatim (CM-WPA-SLICE2-CLOSE-02)
        assertEquals("Children's Privacy Notice", ChildCopy.CHILD_NOTICE_LABEL)
        // Re-inviting a removed child with the same email is not available (legal L-4): no text promises it.
        for (t in listOf(ChildCopy.removeBody("Sam", true), ChildCopy.removeBody("Maya", false), ChildCopy.CHILD_NO_FAMILY_BODY)) {
            assertFalse(t, t.contains("invite", ignoreCase = true))
        }
        assertTrue(ChildCopy.removeBody("Sam", true).endsWith("You can delete their account later."))
        assertFalse("teens cannot be deleted by the guardian (Slice 1 D4)", ChildCopy.removeBody("Maya", false).contains("delete", ignoreCase = true))
    }

    @Test
    fun `Slice 4 re-invitation - list fields, status, new codes and rejoin wording`() {
        val rows = ChildAccounts.parseChildren(
            mapOf(
                "children" to listOf(
                    mapOf("childRef" to "a", "childName" to "Sam", "ageGroup" to "TEEN_13_17", "consentState" to "WITHDRAWN", "membershipState" to "REVOKED", "reinvitable" to true, "awaitingRejoin" to false),
                    mapOf("childRef" to "b", "childName" to "Maya", "ageGroup" to "TEEN_13_17", "consentState" to "GRANTED", "membershipState" to "REVOKED", "codeState" to "ISSUED", "awaitingRejoin" to true),
                    mapOf("childRef" to "c", "childName" to "Ava", "ageGroup" to "CHILD_11_12", "consentState" to "GRANTED", "membershipState" to "ACTIVE"),
                ),
            ),
        )
        assertEquals(listOf(true, false, false), rows.map { it.reinvitable })
        assertEquals(listOf(false, true, false), rows.map { it.awaitingRejoin })
        assertEquals(listOf("Access removed", ChildCopy.WAITING_REJOIN, "In the family"), rows.map { ChildCopy.status(it) })
        assertEquals("a new code before the child rejoins", listOf(false, true, false), rows.map { it.canIssueCode })
        // An older server (no Slice 4 fields): nothing is offered.
        assertFalse(ChildAccounts.parseChildren(mapOf("children" to listOf(mapOf("childRef" to "z", "consentState" to "WITHDRAWN")))).single().reinvitable)
        // Wording: the same account, a new code, signed in. Never "the same email" or a new account.
        for (t in listOf(ChildCopy.reinviteBody("Sam"), ChildCopy.REJOIN_CODE_HELP, ChildCopy.REJOIN_BODY)) {
            assertFalse(t, t.contains("email", ignoreCase = true))
            assertFalse(t, t.contains("new account", ignoreCase = true))
        }
        assertTrue(ChildCopy.reinviteBody("Sam").contains("keeps the account they already have"))
        assertTrue(ChildCopy.REJOIN_CODE_HELP.startsWith("They sign in to their own account"))
    }

    @Test
    fun `the app never creates an Auth account itself (source scan, main source set)`() {
        val root = generateSequence(File("").absoluteFile) { it.parentFile }.first { File(it, "app/src/main").isDirectory }
        val hits = File(root, "app/src/main").walkTopDown().filter { it.extension == "kt" }
            .flatMap { f -> f.readLines().mapIndexedNotNull { i, l -> if (FORBIDDEN.containsMatchIn(l.substringBefore("//"))) "${f.name}:${i + 1}" else null } }
            .toList()
        assertEquals(emptyList<String>(), hits)
    }
}
