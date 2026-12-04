package com.penningtonlabs.baileyscart.family

import java.net.URI
import java.net.URISyntaxException

/**
 * BC-PLAY-READY-01 R1b (AC-5): invite codes as people type, paste and share them. Pure Kotlin.
 *
 * A code is 16 Crockford base32 characters (the backend's `newInviteCode`). People see it as
 * `XXXX-XXXX-XXXX-XXXX`. Input is normalized the Crockford way: case, spaces and dashes are
 * ignored, O reads as 0 and I or L as 1. Anything else is not a code.
 */
object InviteCodes {
    private val CODE = Regex("^[0-9A-HJKMNP-TV-Z]{16}$")

    /** The canonical code, or null when [raw] is not one. */
    fun normalize(raw: String): String? {
        val compact = buildString {
            for (ch in raw.trim()) {
                when (val c = ch.uppercaseChar()) {
                    ' ', '-', ' ' -> Unit
                    'O' -> append('0')
                    'I', 'L' -> append('1')
                    else -> append(c)
                }
            }
        }
        return compact.takeIf { CODE.matches(it) }
    }

    /** `ABCD-EFGH-JKMN-PQRS` for a canonical code. */
    fun format(code: String): String = code.chunked(4).joinToString("-")
}

/**
 * Invite links (PL decision B1, 2026-12-03): `https://<host>/join#<code>`.
 *
 * The code travels in the URL FRAGMENT, never in the path or query:
 *  - a browser never sends a fragment to a server, so the R4 fallback page's host, its logs and any
 *    Referer header never receive the code;
 *  - link-preview crawlers (messaging apps fetching a page title) request the URL without its
 *    fragment, so they never see the code either;
 *  - Android matches intent filters on scheme, host and path only, and delivers the whole URI,
 *    fragment included, in the VIEW intent's data (verified on the emulators, PL-PP-WP03-53).
 *
 * [base] is the build's link base (`FamilyEnvironment.inviteLinkBase`). Debug uses a reserved
 * `.invalid` host that only the emulator intent filter knows; release has no link until R4.
 */
class InviteLinks(base: String) {
    private val baseUri = URI(base)

    init {
        require(baseUri.scheme == "https" && !baseUri.host.isNullOrEmpty() && baseUri.rawFragment == null && baseUri.rawQuery == null) {
            "an invite link base is an https URL without query or fragment"
        }
    }

    fun linkFor(code: String): String = "${baseUri.scheme}://${baseUri.host}${baseUri.path}#${InviteCodes.format(code)}"

    /** The canonical code carried by [link], or null when it is not exactly one of this build's invite links. */
    fun codeFrom(link: String): String? {
        val uri = try {
            URI(link)
        } catch (_: URISyntaxException) {
            return null
        }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return null
        if (!baseUri.host.equals(uri.host, ignoreCase = true) || uri.port != baseUri.port) return null
        if (uri.path != baseUri.path || uri.rawUserInfo != null) return null
        val fragment = uri.fragment ?: return null
        return InviteCodes.normalize(fragment)
    }
}
