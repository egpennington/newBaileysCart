package com.penningtonlabs.baileyscart.family

/*
 * WP-A family participation Slice 2 (spec r5; CM-WPA-SLICE2-IMPL-01): the pure parts of server registration,
 * "Join your family!", "Invite your child", child setup and parental management. JVM-tested
 * (ChildAccountsTest). No Android types here.
 *
 * Every account is created by the server (account.register, children.redeem); the app never creates a Firebase
 * Auth account itself (scripts/check-no-client-signup.mjs, mandatory in FORGE). The age decision is the
 * server's: the app only checks that a date of birth is a real calendar date, and keeps nothing.
 */

/**
 * Customer-facing text. Revised per CipherMuse CM-WPA-SLICE2-REVIEW-01 (copy corrections); pending PL approval.
 * Wording must match implemented behaviour. Slice 4 adds re-invitation of the SAME account (the child signs in
 * and enters a new code); adopting an existing account by email is still not available (legal L-4), so no text
 * promises it. The Slice 4 strings below are CODI proposals awaiting PL approval (criterion 45).
 */
object ChildCopy {
    // Create account: the neutral age screen (no hint of any threshold).
    const val DOB_LABEL = "Date of birth"
    const val DAY = "Day"
    const val MONTH = "Month"
    const val YEAR = "Year"
    const val DOB_INVALID = "Please enter a valid date of birth."
    const val PASSWORD_SHORT = "Choose a password of at least 8 characters."
    const val EMAIL_INVALID = "Enter a valid email address."
    const val RATE_LIMITED = "Too many tries. Wait a while and try again."
    const val SIGN_IN_AFTER_REGISTER =
        "We couldn't sign you in. If you already have an account, sign in or reset your password."

    // RD-7: the under-18 outcome of the age screen.
    const val JOIN_TITLE = "Join your family!"
    const val JOIN_BODY = "Ask your parent or guardian to invite you from their Bailey's Cart app. They'll give you a setup code."
    const val JOIN_HAVE_CODE = "I have a setup code"
    const val BACK_TO_SIGN_IN = "Back to sign in"

    // Child setup (children.redeem).
    const val SETUP_ENTRY = "Set up a child account"
    const val SETUP_TITLE = "Set up your account"
    const val SETUP_BODY = "Enter the setup code from your parent, the email address they used, and a password you choose."
    const val SETUP_CODE = "Setup code"
    const val SETUP_BUTTON = "Set up my account"
    const val SETUP_INVALID = "This code can't be used. Check it with your parent, or ask them for a new one."

    // Slice 4 (PROPOSED, PL approval pending): a removed child rejoins on their existing account.
    const val REJOIN_ENTRY = "I have a setup code"
    const val REJOIN_BODY = "Enter the new setup code from your parent or guardian."
    const val REJOIN_BUTTON = "Join my family"
    const val INVITE_AGAIN = "Invite again"
    fun reinviteTitle(name: String) = "Invite $name again?"
    fun reinviteBody(name: String) =
        "$name keeps the account they already have. You'll get a new setup code to give them. They sign in and enter it to rejoin your family."
    const val REJOIN_CODE_HELP = "They sign in to their own account and enter it. It works once and expires in 48 hours."
    const val WAITING_REJOIN = "Waiting for them to rejoin"

    // Child email check (activation needs a verified email).
    const val CHILD_VERIFY_TITLE = "Check your email to finish"
    fun childVerifyBody(email: String) = "We sent a link to $email. Open it, then come back and tap \"I've verified\"."

    // A child account with no family (removed or withdrawn).
    const val CHILD_NO_FAMILY_TITLE = "You're not in a family right now"
    const val CHILD_NO_FAMILY_BODY = "Your parent or guardian manages your family membership. Ask them if you have questions."
    const val CHILD_MANAGED = "Your parent or guardian manages your family membership."

    // Parent: Invite your child.
    const val INVITE_CHILD = "Invite your child"
    const val CHILD_NAME = "Your child's first name"
    const val CHILD_EMAIL = "Their email address"
    const val CHILD_EMAIL_HINT = "No email of their own? Use yours with +name, like you+maya@example.com."
    const val AGE = "Age"
    const val AGE_11_12 = "11–12"
    const val AGE_13_17 = "13–17"
    fun declaration(name: String) =
        "I'm ${name.ifBlank { "my child" }}'s parent or legal guardian, and I agree to let them use Bailey's Cart with our family."
    /** PL-approved wording (CM-WPA-SLICE2-CLOSE-02), verbatim. */
    const val EXPLANATION =
        "Bailey's Cart uses your child's name, email address and the items they add to help your family shop together. " +
            "Our sign-in service securely manages their password.\n\n" +
            "You can manage your child's access to your family's shopping list."

    /** The complete notice for parents; the section is drafted in Slice 3 (pending legal approval). */
    const val CHILD_NOTICE_LABEL = "Children's Privacy Notice"
    const val CHILD_NOTICE_URL = "https://baileyscart.com/privacy#children"
    fun inviteButton(name: String) = "Invite ${name.ifBlank { "your child" }}"
    fun codeTitle(name: String) = "Give $name this setup code"
    const val CODE_HELP = "They enter it in the app with their email address. It works once and expires in 48 hours."
    fun pendingBody(name: String) = "One more step before $name can join. We'll confirm your permission, then you can get a setup code here."
    const val UNAVAILABLE = "Child accounts aren't available yet."
    const val NEED_NAME_EMAIL_DECLARATION = "Enter their first name and email address, choose an age, and tick the box."

    // Parent: Your children.
    const val YOUR_CHILDREN = "Your children"
    const val NEW_CODE = "New setup code"
    const val REMOVE_ACCESS = "Remove access"
    const val DELETE_CHILD = "Delete account"
    fun removeTitle(name: String) = "Remove $name's access?"
    /** [canDeleteLater]: only an under-13 account can be deleted by the guardian (Slice 1 D4; teens: legal L-6). */
    fun removeBody(name: String, canDeleteLater: Boolean) =
        "$name loses access to the family list right away. Their account stays, but it can no longer be used with your family." +
            if (canDeleteLater) " You can delete their account later." else ""
    fun deleteTitle(name: String) = "Delete $name's account?"
    fun deleteBody(name: String) =
        "This removes their access right away and deletes their account. Their name and email address are removed; " +
            "items they added stay on the list without their name."
    const val YOUR_PASSWORD = "Your password"
    fun removed(name: String) = "$name's access was removed."
    fun deleted(name: String) = "$name's account was deleted."
    fun deleting(name: String) = "$name's access was removed. Deleting their account finishes on our side shortly."

    fun status(c: ChildSummary): String = when {
        c.awaitingRejoin -> WAITING_REJOIN
        c.consentState == "WITHDRAWN" -> "Access removed"
        c.consentState == "EXPIRED" -> "Expired"
        c.consentState == "PENDING_VERIFICATION" -> "Waiting for permission"
        c.membershipState == "ACTIVE" -> "In the family"
        c.membershipState == "PENDING_VERIFICATION" -> "Checking their email"
        c.membershipState != null -> "Access removed"
        else -> "Waiting for setup"
    }

    fun ageLabel(group: String) = if (group == "CHILD_11_12") AGE_11_12 else AGE_13_17
}

/** The signed-in account is a child account (account.getSession `child`). */
data class ChildSelf(val ageGroup: String, val name: String?, val membership: String)

/** children.list row. */
data class ChildSummary(
    val childRef: String,
    val name: String?,
    val ageGroup: String,
    val consentState: String,
    val membershipState: String?,
    val codeState: String?,
    /** Slice 4: the account still exists and is in no family: the guardian may invite it again. */
    val reinvitable: Boolean = false,
    /** Slice 4: re-invited, code not used yet. */
    val awaitingRejoin: Boolean = false,
) {
    /** A guardian can get a new code before the child has set up their account, or before they rejoin. */
    val canIssueCode: Boolean get() = consentState == "GRANTED" && (membershipState == null || awaitingRejoin)
    val canRemove: Boolean get() = consentState == "GRANTED" || consentState == "PENDING_VERIFICATION"

    /** Slice 1 D4: a guardian may delete only an under-13 account (teens await legal L-6). */
    val canDelete: Boolean get() = ageGroup == "CHILD_11_12" && consentState != "EXPIRED" && (membershipState != null || consentState == "GRANTED")
}

/** children.invite / children.issueCode / children.reinvite. [code] is shown once; a replay carries null. */
data class ChildCodeIssued(
    val childRef: String,
    val consentState: String,
    val code: String?,
    val expiresAtMillis: Long?,
    /** Slice 4: a rejoin code (the child signs in to their existing account to use it). */
    val rejoin: Boolean = false,
)

object ChildAccounts {
    private val EMAIL = Regex("^[^\\s@]{1,64}@[^\\s@]{1,255}$")
    const val PASSWORD_MIN = 8

    /** A real calendar date from three typed fields, as YYYY-MM-DD; null otherwise. No age logic here. */
    fun dateOfBirth(day: String, month: String, year: String): String? {
        val d = day.trim().toIntOrNull() ?: return null
        val m = month.trim().toIntOrNull() ?: return null
        val y = year.trim().takeIf { it.length == 4 }?.toIntOrNull() ?: return null
        if (y < 1 || m !in 1..12 || d < 1) return null
        val leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
        val days = intArrayOf(31, if (leap) 29 else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[m - 1]
        if (d > days) return null
        return "%04d-%02d-%02d".format(y, m, d)
    }

    fun validEmail(raw: String): Boolean = raw.trim().lowercase().let { it.length <= 254 && EMAIL.matches(it) }

    fun validPassword(raw: String): Boolean = raw.codePointCount(0, raw.length) in PASSWORD_MIN..128

    /** Setup codes use the invitation code alphabet (16 Crockford characters; dashes and spaces ignored). */
    fun normalizeCode(raw: String): String? = InviteCodes.normalize(raw)

    /** account.getSession → the child block, or null for an adult (or an older server). */
    fun parseChild(data: Map<*, *>): ChildSelf? {
        val c = data["child"] as? Map<*, *> ?: return null
        val group = c["ageGroup"] as? String ?: return null
        return ChildSelf(group, c["name"] as? String, c["membership"] as? String ?: "NONE")
    }

    fun parseChildren(data: Map<*, *>): List<ChildSummary> = (data["children"] as? List<*>).orEmpty().mapNotNull { row ->
        val m = row as? Map<*, *> ?: return@mapNotNull null
        val ref = m["childRef"] as? String ?: return@mapNotNull null
        ChildSummary(
            childRef = ref,
            name = m["childName"] as? String,
            ageGroup = m["ageGroup"] as? String ?: "TEEN_13_17",
            consentState = m["consentState"] as? String ?: "",
            membershipState = m["membershipState"] as? String,
            codeState = m["codeState"] as? String,
            reinvitable = m["reinvitable"] == true,
            awaitingRejoin = m["awaitingRejoin"] == true,
        )
    }

    fun parseCode(data: Map<*, *>, expiresAt: (String) -> Long?): ChildCodeIssued? {
        val ref = data["childRef"] as? String ?: return null
        return ChildCodeIssued(
            childRef = ref,
            consentState = data["consentState"] as? String ?: "GRANTED",
            code = data["code"] as? String,
            expiresAtMillis = (data["codeExpiresAt"] as? String)?.let(expiresAt),
        )
    }

    /** Where the app goes after an account.register refusal. */
    sealed interface RegisterOutcome {
        data object JoinYourFamily : RegisterOutcome
        data class Message(val text: String) : RegisterOutcome
    }

    fun registerRefusal(code: String): RegisterOutcome = when (code) {
        "AGE_REQUIREMENT_NOT_MET" -> RegisterOutcome.JoinYourFamily
        "RATE_LIMITED" -> RegisterOutcome.Message(ChildCopy.RATE_LIMITED)
        "VALIDATION_FAILED" -> RegisterOutcome.Message("Check your details and try again.")
        else -> RegisterOutcome.Message("Something went wrong. Try again.")
    }

    fun redeemRefusal(code: String): String = when (code) {
        "SETUP_CODE_INVALID" -> ChildCopy.SETUP_INVALID
        "RATE_LIMITED" -> ChildCopy.RATE_LIMITED
        "VALIDATION_FAILED" -> "Check your details and try again."
        else -> "Something went wrong. Try again."
    }
}
