package com.penningtonlabs.baileyscart.family

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** BC-PLAY-READY-01 R1b (AC-5, PL decision B1; PL-PP-WP03-53): invite codes and fragment links. */
class InviteLinksTest {
    private val links = InviteLinks("https://join.baileyscart.invalid/join")

    @Test
    fun codesAreNormalizedTheCrockfordWay() {
        assertEquals("ABCD0123EFGH4567", InviteCodes.normalize(" abcd-o123 efgh-4567 "))
        assertEquals("1111222233334444", InviteCodes.normalize("IiLl-2222-3333-4444"))
        assertEquals("ABCD-EFGH-JKMN-PQRS", InviteCodes.format("ABCDEFGHJKMNPQRS"))
        assertNull("U is never in a code", InviteCodes.normalize("UUUU-2222-3333-4444"))
        assertNull("15 characters", InviteCodes.normalize("ABCD-EFGH-JKMN-PQR"))
        assertNull("17 characters", InviteCodes.normalize("ABCD-EFGH-JKMN-PQRST"))
        assertNull(InviteCodes.normalize("ABCD/EFGH/JKMN/PQRS"))
        assertNull(InviteCodes.normalize(""))
    }

    @Test
    fun theCodeTravelsOnlyInTheFragment() {
        val link = links.linkFor("ABCDEFGHJKMNPQRS")
        assertEquals("https://join.baileyscart.invalid/join#ABCD-EFGH-JKMN-PQRS", link)
        assertEquals("ABCDEFGHJKMNPQRS", links.codeFrom(link))
        assertEquals("ABCDEFGHJKMNPQRS", links.codeFrom("HTTPS://JOIN.baileyscart.invalid/join#abcdefghjkmnpqrs"))
    }

    @Test
    fun anythingButExactlyThisBuildsJoinLinkIsRefused() {
        for (bad in listOf(
            "https://join.baileyscart.invalid/join?code=ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid/join/ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid/join",
            "http://join.baileyscart.invalid/join#ABCDEFGHJKMNPQRS",
            "https://evil.example/join#ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid.evil.example/join#ABCDEFGHJKMNPQRS",
            "https://user@join.baileyscart.invalid/join#ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid:8443/join#ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid/joinx#ABCDEFGHJKMNPQRS",
            "https://join.baileyscart.invalid/join#not-a-code",
            "not a url at all ::",
        )) {
            assertNull(bad, links.codeFrom(bad))
        }
    }
}
