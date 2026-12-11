package com.penningtonlabs.baileyscart.family

/**
 * BC-ELIG-01 Operation Yukon conversion (LEG-02B copy, D-Y1 to D-Y4, CM-ELIG-05).
 *
 * With no usable family, the app shows either the neutral welcome screen or the conversion screen.
 * The choice comes ONLY from the server's `account.getSession` status, never from this phone's saved
 * state, so it is the same after a reinstall, cleared storage or on a new phone (D-Y4). The conversion
 * screen ("Your family is no longer available") is shown only when this account really had an accepted
 * membership that ended; an account that is ineligible for another reason sees the welcome screen and
 * is never told a family was taken away (CM-ELIG-05).
 */
object Conversion {
    const val TITLE = "Your family is no longer available"
    const val MESSAGE = "You no longer have access to your previous family's shopping list."
    const val CTA = "Start your own family and make Bailey's Cart yours!"
    const val CREATE = "Create My Family"
    const val JOIN = "Join Another Family"

    /** D-Y2: the server refused an ineligible create while paid plans don't exist yet. */
    const val SUBSCRIPTION_REQUIRED = "SUBSCRIPTION_REQUIRED"
    const val PAID_PLANS_NOT_AVAILABLE = "Paid family plans aren't available yet. You can still join another family."

    /** Conversion screen only for an account the server says had an accepted membership that ended. */
    fun showConversion(status: AccountStatus?): Boolean = status?.endedMembership == true
}
