package com.penningtonlabs.baileyscart.family

import android.app.Application
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import androidx.lifecycle.AndroidViewModel
import com.google.firebase.FirebaseNetworkException
import com.google.firebase.auth.EmailAuthProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidCredentialsException
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.auth.UserProfileChangeRequest
import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.ItemId
import com.penningtonlabs.baileyscart.core.model.offline.ItemName
import com.penningtonlabs.baileyscart.core.model.offline.NameValidation
import com.penningtonlabs.baileyscart.core.model.offline.ProjectedItem
import java.util.UUID
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/** Process-wide threads for the family app. */
internal object FamilySyncRuntime {
    /** One serial thread: every engine task, store call and adapter callback, in order. */
    val serial: Executor = Executors.newSingleThreadExecutor { r -> Thread(r, "family-sync") }

    /** Callable HTTP I/O, so a slow request never blocks [serial]. */
    val io: Executor = Executors.newSingleThreadExecutor { r -> Thread(r, "family-sync-io") }

    private val timer: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "family-sync-retry") }

    val scheduler = RetryScheduler { delayMillis, task ->
        val f = timer.schedule(task, delayMillis, TimeUnit.MILLISECONDS)
        return@RetryScheduler { f.cancel(false) }
    }

    /** No list contents, names, emails, tokens or uids are traced. Debug: logcat; release: nothing. */
    fun trace(line: String) = familyEnvironment().trace(line)
}

/** R1b: the account screens before sign-in. WP-A Slice 2: "Join your family!" and child setup. */
enum class AuthMode { SIGN_IN, CREATE_ACCOUNT, RESET_PASSWORD, JOIN_YOUR_FAMILY, SETUP_CHILD }

/** R1b: the pages of the family app once a family is open. WP-A Slice 2: Invite your child (owner). */
enum class FamilyPage { LIST, MEMBERS, INVITE, SETTINGS, INVITE_CHILD }

sealed interface FamilyUi {
    data object Starting : FamilyUi

    data class SignedOut(val mode: AuthMode = AuthMode.SIGN_IN, val busy: Boolean = false, val message: String? = null) : FamilyUi

    /** R1b: a display name is set once, before creating or joining a family (AC-2). */
    data class NeedsName(val busy: Boolean = false, val message: String? = null) : FamilyUi

    /** [child]: a child account finishing setup (the child copy; activation follows verification). */
    data class Unverified(val email: String, val message: String? = null, val child: Boolean = false) : FamilyUi

    /**
     * [conversion] (BC-ELIG-01): show the Operation Yukon conversion copy; true only when the server
     * says this account had an accepted membership that ended (Conversion.showConversion).
     */
    data class NoFamily(val busy: Boolean = false, val message: String? = null, val conversion: Boolean = false, val child: Boolean = false) : FamilyUi

    data class InFamily(
        val screen: EngineScreen,
        val isOwner: Boolean,
        /** The open family's name, when the server reported it. */
        val familyName: String? = null,
        /** Every usable family of this account (the picker is shown only when there are two or more). */
        val families: List<SessionFamily> = emptyList(),
        val page: FamilyPage = FamilyPage.LIST,
        val members: List<Member>? = null,
        val invite: InviteIssued? = null,
        val busy: Boolean = false,
        val message: String? = null,
        /** WP-A Slice 2: a child account (restricted UI; the server enforces the same restrictions). */
        val isChild: Boolean = false,
        /** WP-A Slice 2, owner: this guardian's children (children.list), null until loaded. */
        val children: List<ChildSummary>? = null,
        /** WP-A Slice 2, owner: the code just issued, with the child's name (shown once). */
        val childCode: Pair<String, ChildCodeIssued>? = null,
    ) : FamilyUi

    /** R2: [reason] chooses the message; [familyName] is the name this device last knew, if any. */
    data class Revoked(
        val unsent: Int,
        val outcome: PurgeOutcome,
        val reason: RevokeReason = RevokeReason.NO_LONGER_MEMBER,
        val familyName: String? = null,
    ) : FamilyUi
}

/** R2: the Leave confirmation. [unsent] is null when the count is not known. */
data class LeavePrompt(val familyName: String?, val unsent: Int?, val busy: Boolean = false, val message: String? = null)

/**
 * R2: the Delete-account confirmation (password re-entry). F-1: [consequence] chooses the explanation,
 * from a fresh `account.getSession` (see [DeleteConsequences]); [check] tells one opening from the next.
 */
data class DeletePrompt(
    val consequence: DeleteConsequence,
    val check: Long,
    val busy: Boolean = false,
    val message: String? = null,
)

/** WP-A Slice 2: the guardian's confirmation (password re-entry) to remove a child's access or delete their account. */
data class ChildActionPrompt(
    val delete: Boolean,
    val child: ChildSummary,
    val busy: Boolean = false,
    val message: String? = null,
    /** WP-A Slice 4: Invite again (children.reinvite also needs a recent sign-in). */
    val reinvite: Boolean = false,
)

/** The sign-out confirmation (D11-3). [unsent] is null when the count is not known (store locked or opening). */
data class SignOutPrompt(val unsent: Int?)

/**
 * The family app's screen state (BC-FAMILY-SYNC-01 Step 2; BC-PLAY-READY-01 R1a: every build type,
 * the build type's [FamilyEnvironment] decides the backend; R1b: the customer experience).
 *
 * R1b journey: sign in or create an account (with password reset) -> set a display name -> verify
 * the email -> create a family or join one (typed, pasted or linked code; preview first, verified
 * email at join) -> the shared list, with Members, Invite (owner), Settings and a family picker.
 * The last family used is reopened on the next start (offline from its encrypted saved copy).
 *
 * D-11: stores open only for the signed-in, verified account ([VerifiedStoreGate]); sign-out is
 * confirmed and purges this account's local copies. Only created when the environment is
 * [FamilyEnvironment.configured] (FamilySyncActivity checks first, PL decision B2).
 */
class FamilyViewModel(application: Application) : AndroidViewModel(application) {
    var ui: FamilyUi by mutableStateOf(FamilyUi.Starting)
        private set

    /** Non-null while the sign-out confirmation is shown. */
    var signOutPrompt: SignOutPrompt? by mutableStateOf(null)
        private set

    /** R2: non-null while the Leave confirmation is shown. */
    var leavePrompt: LeavePrompt? by mutableStateOf(null)
        private set

    /** R2: non-null while the Delete-account confirmation is shown. */
    var deletePrompt: DeletePrompt? by mutableStateOf(null)
        private set

    /** WP-A Slice 2: non-null while a guardian confirms removing a child's access or deleting their account. */
    var childPrompt: ChildActionPrompt? by mutableStateOf(null)
        private set

    /** R1b: joining a family (preview, verify, join), shown over the current screen when not Idle. */
    var join: JoinState by mutableStateOf(JoinState.Idle)
        private set

    /**
     * WP-B (Addendum B): this account acknowledged the trial-ended message for the open family on this device.
     * The message shows only while the server has confirmed read-only and this is false.
     */
    var trialAcknowledged: Boolean by mutableStateOf(false)
        private set

    /** The environment banner (empty in customer builds). */
    val banner: String = FamilyFirebase.environment.banner

    /** R1b: this build's invite links, or null (release until R4: codes only). */
    val inviteLinks: InviteLinks? = FamilyFirebase.environment.inviteLinkBase?.let(::InviteLinks)

    private val main = Handler(Looper.getMainLooper())
    private val mainExecutor = Executor { main.post(it) }
    private val auth = FirebaseAuth.getInstance(FamilyFirebase.app(application))
    private val backend = CallableBackend(application, mainExecutor)
    private val prefs = application.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** WP-B: the device-local acknowledgement, in the same app-private preferences (hashed keys). */
    private val acks = Acknowledgements(SharedPrefsPort(prefs))
    private val stores: FamilyStoreFactory = VerifiedStoreGate(EncryptedFamilyStore(application)) { uid ->
        auth.currentUser?.let { it.uid == uid && it.isEmailVerified } == true
    }
    private val joinFlow = JoinFlow(
        backend = backend,
        links = inviteLinks,
        isVerified = { auth.currentUser?.isEmailVerified == true },
        newOpId = { UUID.randomUUID().toString() },
        publish = ::onJoinState,
    )

    /** R2: leave and delete act only on a server decision (FamilyExit). */
    private val exit = FamilyExit(backend) { UUID.randomUUID().toString() }

    private var engine: FamilySyncEngine? = null
    private var familyId: String? = null
    private var familyEpoch: Long = 1
    private var isOwner = false
    private var visible = false

    /** F-1: counts Delete-account openings, so a late session answer never updates a newer prompt. */
    private var deleteChecks = 0L

    /** R1b: an invite link that arrived before the account could preview it (signed out or unnamed). */
    private var pendingLink: String? = null

    /** WP-A Slice 2: the signed-in account's child block from the last session (null for adults). */
    private var childAccount: ChildSelf? = null

    /** WP-A Slice 2: reused while the same registration or redemption is retried (server idempotency/lease). */
    private var pendingRegister: Pair<String, String>? = null
    private var pendingRedeem: Pair<String, String>? = null
    private var pendingChildInvite: Pair<String, String>? = null

    /** Reused until the command succeeds, so a retry is the same operation (idempotency). */
    private var pendingCreateOpId: String? = null
    private var pendingInviteOpId: String? = null
    private var pendingProfile: Pair<String, String>? = null

    init {
        FamilySyncRuntime.trace("op=VM_CREATED")
        resume()
    }

    // ---- lifecycle (Activity) ----------------------------------------------------------------

    fun onVisible() {
        visible = true
        engine?.onVisible()
    }

    fun onHidden() {
        visible = false
        engine?.onHidden()
    }

    fun onNetwork(available: Boolean) {
        if (available) engine?.onNetworkAvailable() else engine?.onNetworkLost()
    }

    // ---- account -------------------------------------------------------------------------------

    /**
     * WP-A Slice 2 (spec r3 §3.5): after an under-18 answer the create form is not offered again on this
     * device; "Join your family!" is shown instead (RD-7). A UX measure only: the server decides (L-2).
     */
    fun showAuth(mode: AuthMode) {
        val refused = prefs.getBoolean(AGE_REFUSED_KEY, false)
        ui = FamilyUi.SignedOut(if (mode == AuthMode.CREATE_ACCOUNT && refused) AuthMode.JOIN_YOUR_FAMILY else mode)
    }

    /**
     * WP-A Slice 2: every account is created by the server (account.register, with the neutral date-of-birth
     * screen). The app then signs in like any account and sends the usual verification email. The app never
     * creates a Firebase Auth account itself (scripts/check-no-client-signup.mjs).
     */
    fun signUp(email: String, password: String, day: String, month: String, year: String) {
        val dob = ChildAccounts.dateOfBirth(day, month, year)
        val problem = when {
            !ChildAccounts.validEmail(email) -> ChildCopy.EMAIL_INVALID
            !ChildAccounts.validPassword(password) -> ChildCopy.PASSWORD_SHORT
            dob == null -> ChildCopy.DOB_INVALID
            else -> null
        }
        if (problem != null || dob == null) {
            ui = FamilyUi.SignedOut(AuthMode.CREATE_ACCOUNT, message = problem)
            return
        }
        val key = email.trim().lowercase()
        val opId = pendingRegister?.takeIf { it.first == key }?.second ?: UUID.randomUUID().toString()
        pendingRegister = key to opId
        ui = FamilyUi.SignedOut(AuthMode.CREATE_ACCOUNT, busy = true)
        backend.register(opId, dob, email, password) { r ->
            when (r) {
                is CallResult.Ok -> {
                    pendingRegister = null
                    signInNewAccount(email, password, AuthMode.CREATE_ACCOUNT)
                }
                is CallResult.Rejected -> when (val outcome = ChildAccounts.registerRefusal(r.code)) {
                    ChildAccounts.RegisterOutcome.JoinYourFamily -> {
                        pendingRegister = null
                        prefs.edit { putBoolean(AGE_REFUSED_KEY, true) }
                        ui = FamilyUi.SignedOut(AuthMode.JOIN_YOUR_FAMILY)
                    }
                    is ChildAccounts.RegisterOutcome.Message -> ui = FamilyUi.SignedOut(AuthMode.CREATE_ACCOUNT, message = outcome.text)
                }
                else -> ui = FamilyUi.SignedOut(AuthMode.CREATE_ACCOUNT, message = UNREACHABLE)
            }
        }
    }

    /**
     * WP-A Slice 2 (spec r3 §3.6): set up a child account with the parent's setup code, the authorized email and a
     * password the child chooses. The server creates the account (unverified); the app signs in and sends the
     * verification email; the membership activates only after the link is opened.
     */
    fun setupChild(rawCode: String, email: String, password: String) {
        val code = ChildAccounts.normalizeCode(rawCode)
        val problem = when {
            code == null -> ChildCopy.SETUP_INVALID
            !ChildAccounts.validEmail(email) -> ChildCopy.EMAIL_INVALID
            !ChildAccounts.validPassword(password) -> ChildCopy.PASSWORD_SHORT
            else -> null
        }
        if (problem != null || code == null) {
            ui = FamilyUi.SignedOut(AuthMode.SETUP_CHILD, message = problem)
            return
        }
        val key = code + "|" + email.trim().lowercase()
        val opId = pendingRedeem?.takeIf { it.first == key }?.second ?: UUID.randomUUID().toString()
        pendingRedeem = key to opId
        ui = FamilyUi.SignedOut(AuthMode.SETUP_CHILD, busy = true)
        backend.redeemChild(opId, code, email, password) { r ->
            when (r) {
                is CallResult.Ok -> {
                    pendingRedeem = null
                    signInNewAccount(email, password, AuthMode.SETUP_CHILD)
                }
                is CallResult.Rejected -> ui = FamilyUi.SignedOut(AuthMode.SETUP_CHILD, message = ChildAccounts.redeemRefusal(r.code))
                else -> ui = FamilyUi.SignedOut(AuthMode.SETUP_CHILD, message = UNREACHABLE)
            }
        }
    }

    /** After a server-created account: sign in, send the verification email, continue. The same answer on failure. */
    private fun signInNewAccount(email: String, password: String, mode: AuthMode) {
        auth.signInWithEmailAndPassword(email.trim(), password).addOnCompleteListener(mainExecutor) { t ->
            val user = if (t.isSuccessful) t.result?.user else null
            if (user == null) {
                ui = FamilyUi.SignedOut(
                    if (mode == AuthMode.SETUP_CHILD) AuthMode.SETUP_CHILD else AuthMode.SIGN_IN,
                    message = if (t.exception is FirebaseNetworkException) UNREACHABLE else ChildCopy.SIGN_IN_AFTER_REGISTER,
                )
                return@addOnCompleteListener
            }
            if (user.isEmailVerified) resume() else user.sendEmailVerification().addOnCompleteListener(mainExecutor) { resume() }
        }
    }

    fun signIn(email: String, password: String) = authStep(AuthMode.SIGN_IN, email) {
        auth.signInWithEmailAndPassword(email.trim(), password).addOnCompleteListener(mainExecutor) { t ->
            if (!t.isSuccessful) ui = FamilyUi.SignedOut(AuthMode.SIGN_IN, message = authMessage(t.exception)) else resume()
        }
    }

    /** Forgot password: the same answer whether or not the account exists (no account discovery). */
    fun sendPasswordReset(email: String) = authStep(AuthMode.RESET_PASSWORD, email) {
        auth.sendPasswordResetEmail(email.trim()).addOnCompleteListener(mainExecutor) { t ->
            val offline = t.exception is FirebaseNetworkException
            ui = FamilyUi.SignedOut(
                if (offline) AuthMode.RESET_PASSWORD else AuthMode.SIGN_IN,
                message = if (offline) UNREACHABLE else "If an account exists for that email, we sent a link to reset its password.",
            )
        }
    }

    private inline fun authStep(mode: AuthMode, email: String, step: () -> Unit) {
        if (email.isBlank()) {
            ui = FamilyUi.SignedOut(mode, message = "Enter an email address.")
            return
        }
        ui = FamilyUi.SignedOut(mode, busy = true)
        step()
    }

    private fun authMessage(e: Exception?): String = when (e) {
        is FirebaseAuthInvalidCredentialsException, is FirebaseAuthInvalidUserException -> "The email or password isn't right."
        is FirebaseNetworkException -> UNREACHABLE
        else -> "Something went wrong. Try again."
    }

    /**
     * R1b (AC-2): the display name other members see. Stored by `account.setProfile`; the same name
     * is kept on this account's Auth profile so a fresh sign-in knows a name exists.
     */
    fun saveName(raw: String) {
        val user = auth.currentUser ?: return resume()
        val name = raw.trim()
        if (!validDisplayName(name)) {
            nameError("Use 1 to 50 characters, without line breaks or special characters.")
            return
        }
        val pending = pendingProfile
        val opId = if (pending != null && pending.first == name) pending.second else UUID.randomUUID().toString()
        pendingProfile = name to opId
        nameBusy()
        backend.setProfile(opId, name) { r ->
            when (r) {
                is CallResult.Ok -> {
                    pendingProfile = null
                    user.updateProfile(UserProfileChangeRequest.Builder().setDisplayName(r.value).build())
                        .addOnCompleteListener(mainExecutor) {
                            val current = ui
                            if (current is FamilyUi.InFamily) ui = current.copy(busy = false, message = "Name saved.") else resume()
                        }
                }
                else -> nameError("Couldn't save the name: ${describe(r)}")
            }
        }
    }

    private fun nameBusy() {
        val current = ui
        ui = if (current is FamilyUi.InFamily) current.copy(busy = true, message = null) else FamilyUi.NeedsName(busy = true)
    }

    private fun nameError(message: String) {
        val current = ui
        ui = if (current is FamilyUi.InFamily) current.copy(busy = false, message = message) else FamilyUi.NeedsName(message = message)
    }

    /** The name this account last saved (Auth profile), for Settings. */
    val currentName: String? get() = auth.currentUser?.displayName

    /** "I've verified": reload the user, then force a fresh ID token carrying email_verified. */
    fun checkVerified() {
        val user = auth.currentUser ?: return resume()
        user.reload().addOnCompleteListener(mainExecutor) {
            val fresh = auth.currentUser
            if (fresh == null || !fresh.isEmailVerified) {
                if (join is JoinState.NeedsVerification) {
                    joinFlow.confirmJoin() // stays NeedsVerification
                } else {
                    ui = FamilyUi.Unverified(fresh?.email ?: "", "Not verified yet. Open the link in the email first.", child = childAccount != null)
                }
                return@addOnCompleteListener
            }
            fresh.getIdToken(true).addOnCompleteListener(mainExecutor) {
                if (join is JoinState.NeedsVerification) joinFlow.confirmJoin() else resume()
            }
        }
    }

    fun resendVerification() {
        auth.currentUser?.sendEmailVerification()?.addOnCompleteListener(mainExecutor) {
            val current = ui
            if (current is FamilyUi.Unverified) ui = current.copy(message = "Verification email sent again.")
        }
    }

    /** WP-A Slice 2: "I have a setup code" (from "Join your family!" or the sign-in screen). */
    fun showChildSetup() {
        ui = FamilyUi.SignedOut(AuthMode.SETUP_CHILD)
    }

    /** Step 1 of sign-out (D11-3): always confirmed first, showing the unsent changes it will discard. */
    fun requestSignOut() {
        val screen = (ui as? FamilyUi.InFamily)?.screen
        val unsent = when {
            engine == null -> 0
            screen is EngineScreen.Ready -> screen.view.pending
            else -> null // the store is locked or still opening: the count is not known
        }
        signOutPrompt = SignOutPrompt(unsent)
    }

    fun cancelSignOut() {
        signOutPrompt = null
    }

    /**
     * Step 2, after confirmation: the open store and every other family store this account used on
     * this device are purged key first (nothing is sent), then the account is signed out.
     */
    fun confirmSignOut() {
        signOutPrompt = null
        joinFlow.cancel()
        pendingLink = null
        val uid = auth.currentUser?.uid
        if (uid == null) {
            closeEngine()
            ui = FamilyUi.SignedOut()
            return
        }
        ui = FamilyUi.SignedOut(busy = true)
        purgeAccountStores(uid, "SIGNOUT_DONE") { outcomes -> finishSignOut(uid, outcomes) }
    }

    /**
     * D11-3 (and R2 account deletion): the open store and every other family store this account used
     * on this device are purged key first; nothing is sent. [done] runs on the main thread.
     */
    private fun purgeAccountStores(uid: String, traceOp: String, done: (List<PurgeOutcome>) -> Unit) {
        val known = prefs.getStringSet(familiesKey(uid), emptySet()).orEmpty().toSet()
        val e = engine
        val openFamily = familyId
        engine = null
        familyId = null
        val outcomes = ArrayList<PurgeOutcome>()
        val purgeRest: () -> Unit = {
            // On the serial thread, after the engine's own purge (or directly when none is open).
            for (fid in known - setOfNotNull(openFamily)) {
                outcomes += try {
                    stores.purge(uid, fid)
                } catch (_: Exception) {
                    PurgeOutcome.FAILED
                }
            }
            FamilySyncRuntime.trace("op=$traceOp stores=${outcomes.size} failed=${outcomes.count { it == PurgeOutcome.FAILED }}")
            main.post { done(outcomes) }
        }
        if (e != null && openFamily != null) {
            e.discardForSignOut { outcome ->
                outcomes += outcome
                purgeRest()
            }
        } else {
            e?.close()
            FamilySyncRuntime.serial.execute(purgeRest)
        }
    }

    /** Removes this account's saved preferences; the family list is kept only if a purge failed. */
    private fun forgetAccount(uid: String, failed: Boolean) {
        val known = prefs.getStringSet(familiesKey(uid), emptySet()).orEmpty()
        prefs.edit {
            remove(lastFamilyKey(uid))
            remove(ownerKey(uid))
            remove(childKey(uid))
            for (fid in known) {
                remove(accessKey(uid, fid) + ":ro")
                remove(accessKey(uid, fid) + ":until")
            }
            if (!failed) remove(familiesKey(uid))
        }
    }

    private fun finishSignOut(uid: String, outcomes: List<PurgeOutcome>) {
        val failed = outcomes.any { it == PurgeOutcome.FAILED }
        forgetAccount(uid, failed)
        auth.signOut()
        ui = FamilyUi.SignedOut(message = if (failed) "Signed out. This phone's saved copy couldn't be fully removed." else null)
    }

    // ---- R2: leave, remove, delete account ---------------------------------------------------

    /** Members only (the owner cannot leave). Always confirmed first, with the unsent changes it discards. */
    fun requestLeave() {
        val current = ui as? FamilyUi.InFamily ?: return
        if (current.isOwner) return
        val unsent = (current.screen as? EngineScreen.Ready)?.view?.pending
        leavePrompt = LeavePrompt(current.familyName, unsent)
    }

    fun cancelLeave() {
        if (leavePrompt?.busy != true) leavePrompt = null
    }

    /** After confirmation: the server ends the membership first; only then is this device's copy purged. */
    fun confirmLeave() {
        val prompt = leavePrompt ?: return
        val uid = auth.currentUser?.uid ?: return
        val fid = familyId ?: return
        val epoch = familyEpoch
        val e = engine
        leavePrompt = prompt.copy(busy = true, message = null)
        exit.leave(
            fid,
            epoch,
            purge = { report ->
                engine = null
                familyId = null
                val deliver: (PurgeOutcome) -> Unit = { outcome -> main.post { report(outcome) } }
                if (e != null) {
                    e.discardAfterLeave(deliver)
                } else {
                    FamilySyncRuntime.serial.execute {
                        deliver(try { stores.purge(uid, fid) } catch (_: Exception) { PurgeOutcome.FAILED })
                    }
                }
            },
        ) { result ->
            when (result) {
                is FamilyExit.LeaveResult.Left -> {
                    leavePrompt = null
                    prefs.edit {
                        remove(lastFamilyKey(uid))
                        remove(accessKey(uid, fid) + ":ro")
                        remove(accessKey(uid, fid) + ":until")
                        if (result.outcome != PurgeOutcome.FAILED) {
                            putStringSet(familiesKey(uid), prefs.getStringSet(familiesKey(uid), emptySet()).orEmpty() - fid)
                        }
                    }
                    acks.forgetFamily(uid, fid) // WP-B (CM-DES-04): leaving ends this family's acknowledgement
                    ui = FamilyUi.Revoked(prompt.unsent ?: 0, result.outcome, RevokeReason.LEFT, prompt.familyName)
                }
                is FamilyExit.LeaveResult.Refused -> leavePrompt = prompt.copy(busy = false, message = "Couldn't leave: ${result.code}")
                FamilyExit.LeaveResult.NotConfirmed -> leavePrompt = prompt.copy(busy = false, message = UNREACHABLE)
            }
        }
    }

    /** Owner only (the server refuses anyone else). [member] comes from the owner's Members page. */
    fun removeMember(member: Member) {
        val fid = familyId ?: return
        val ref = member.memberRef ?: return
        (ui as? FamilyUi.InFamily)?.let { ui = it.copy(busy = true, message = null) }
        backend.removeMember(UUID.randomUUID().toString(), fid, familyEpoch, ref) { r ->
            val current = ui as? FamilyUi.InFamily ?: return@removeMember
            if (familyId != fid) return@removeMember
            val who = member.displayName ?: "The member"
            val outcome = when (r) {
                is CallResult.Ok -> "$who was removed from the family."
                is CallResult.Rejected -> if (r.code == "MEMBER_NOT_FOUND") "$who is no longer a member." else "Couldn't remove $who: ${r.code}"
                else -> "Couldn't remove $who: ${describe(r)}"
            }
            ui = current.copy(busy = false, message = outcome)
            loadMembers(then = outcome)
        }
    }

    /**
     * F-1: any signed-in user may ask to delete their own account (Settings in a family; the name,
     * verification and no-family screens otherwise). The explanation comes from a fresh session, never
     * from this screen's state; until it arrives, confirm stays disabled.
     */
    fun requestDeleteAccount() {
        if (auth.currentUser == null || deletePrompt?.busy == true) return
        val check = ++deleteChecks
        deletePrompt = DeletePrompt(DeleteConsequence(DeleteScope.CHECKING), check)
        backend.getSession { r ->
            val prompt = deletePrompt
            if (prompt == null || prompt.check != check) return@getSession // closed or reopened meanwhile
            deletePrompt = prompt.copy(consequence = DeleteConsequences.from(r))
        }
    }

    fun cancelDeleteAccount() {
        if (deletePrompt?.busy != true) deletePrompt = null
    }

    /**
     * After the user re-entered their password: sign in again (a fresh ID token, auth_time now), then
     * account.delete. Only a server acceptance purges this device's copies and signs out.
     */
    fun confirmDeleteAccount(password: String) {
        val prompt = deletePrompt ?: return
        if (prompt.busy || !DeleteConsequences.canConfirm(prompt.consequence)) return
        val user = auth.currentUser ?: return
        val email = user.email
        if (email.isNullOrBlank() || password.isEmpty()) {
            deletePrompt = prompt.copy(message = "Enter your password to confirm.")
            return
        }
        deletePrompt = prompt.copy(busy = true, message = null)
        user.reauthenticate(EmailAuthProvider.getCredential(email, password)).addOnCompleteListener(mainExecutor) { t ->
            if (!t.isSuccessful) {
                deletePrompt = prompt.copy(busy = false, message = authMessage(t.exception))
                return@addOnCompleteListener
            }
            user.getIdToken(true).addOnCompleteListener(mainExecutor) { fresh ->
                if (!fresh.isSuccessful) {
                    deletePrompt = prompt.copy(busy = false, message = UNREACHABLE)
                    return@addOnCompleteListener
                }
                val uid = user.uid
                exit.deleteAccount(purgeAll = { report -> purgeAccountStores(uid, "DELETE_PURGE", report) }) { result ->
                    when (result) {
                        is FamilyExit.DeleteResult.Deleted -> {
                            deletePrompt = null
                            joinFlow.cancel()
                            pendingLink = null
                            val failed = result.purges.any { it == PurgeOutcome.FAILED }
                            forgetAccount(uid, failed)
                            acks.forgetAccount(uid) // WP-B (CM-DES-04): only deletion, never sign-out, removes these
                            auth.signOut()
                            ui = FamilyUi.SignedOut(
                                message = buildString {
                                    append("Your account was deleted.")
                                    if (result.state == AccountDeletion.IN_PROGRESS) append(" Removing your data finishes on our side shortly.")
                                    if (failed) append(" This phone's saved copy couldn't be fully removed.")
                                },
                            )
                        }
                        FamilyExit.DeleteResult.NeedsSignIn -> deletePrompt = prompt.copy(busy = false, message = "Please enter your password again.")
                        FamilyExit.DeleteResult.Blocked -> deletePrompt = prompt.copy(busy = false, message = "This account can't be deleted while a subscription is active.")
                        FamilyExit.DeleteResult.NotConfirmed -> deletePrompt = prompt.copy(busy = false, message = UNREACHABLE)
                    }
                }
            }
        }
    }

    /** Locked store: open it again without changing anything. */
    fun retryOpen() {
        engine?.retryOpen()
    }

    /** Locked store, after the user confirmed "Reset this device's copy" (D11-4). */
    fun resetLocalCopy() {
        engine?.resetLocalCopy()
    }

    // ---- families --------------------------------------------------------------------------

    private fun resume() {
        val user = auth.currentUser
        when {
            user == null -> {
                childAccount = null
                ui = FamilyUi.SignedOut()
            }
            // WP-A Slice 2: a child account has no Auth display name (the guardian named them on the server). Ask the
            // server before showing the name step; offline, a child account this phone already knows stays a child.
            user.displayName.isNullOrBlank() -> backend.getSessionInfo { r ->
                val child = (r as? CallResult.Ok)?.value?.child
                when {
                    child != null -> resumeChild(user.uid, child)
                    r !is CallResult.Ok && prefs.getBoolean(childKey(user.uid), false) ->
                        ui = if (user.isEmailVerified) FamilyUi.NoFamily(message = UNREACHABLE, child = true) else FamilyUi.Unverified(user.email ?: "", child = true)
                    else -> ui = FamilyUi.NeedsName()
                }
            }
            else -> {
                pendingLink?.let { link ->
                    pendingLink = null
                    joinFlow.offerLink(link)
                }
                if (!user.isEmailVerified) {
                    // AC-1: an invite can be previewed before verifying; creating or joining needs it.
                    if (ui !is FamilyUi.Unverified) ui = FamilyUi.Unverified(user.email ?: "")
                } else {
                    // BC-ELIG-01: bind eligibility history to this account first (D-NAME-1); a failure
                    // is harmless (the server decides at families.create), so continue either way.
                    val uid = user.uid
                    backend.confirmEmail(UUID.randomUUID().toString()) { resolveFamily(uid) }
                }
            }
        }
    }

    /**
     * WP-A Slice 2: a child account. Unverified: the "Check your email to finish" screen. Verified with a membership
     * awaiting verification: children.activate, then the family. Otherwise the family (or the child no-family screen).
     */
    private fun resumeChild(uid: String, child: ChildSelf) {
        childAccount = child
        prefs.edit { putBoolean(childKey(uid), true) }
        val user = auth.currentUser ?: return resume()
        when {
            !user.isEmailVerified -> ui = FamilyUi.Unverified(user.email ?: "", child = true)
            child.membership == "PENDING_VERIFICATION" -> {
                ui = FamilyUi.NoFamily(busy = true, child = true)
                backend.activateChild(UUID.randomUUID().toString()) { r ->
                    when (r) {
                        is CallResult.Ok -> resolveFamily(uid)
                        CallResult.Unreachable -> ui = FamilyUi.NoFamily(message = UNREACHABLE, child = true)
                        else -> ui = FamilyUi.NoFamily(child = true)
                    }
                }
            }
            else -> resolveFamily(uid)
        }
    }

    /**
     * Opens the family this account used last (AC-6), else the first usable one. Offline, it opens
     * the last family from its encrypted saved copy. A saved family the server no longer lists is
     * still opened: the engine's session check confirms the loss of access and purges it.
     */
    private fun resolveFamily(uid: String) {
        if (ui !is FamilyUi.InFamily) ui = FamilyUi.NoFamily(busy = true, conversion = noFamilyConversion())
        val last = prefs.getString(lastFamilyKey(uid), null)
        backend.getSessionInfo { r ->
            when (r) {
                is CallResult.Ok -> {
                    childAccount = r.value.child
                    if (r.value.child != null) prefs.edit { putBoolean(childKey(uid), true) }
                    val usable = r.value.families.filter { it.accessMode != "NONE" }
                    val pick = usable.firstOrNull { it.familyId == last } ?: usable.firstOrNull()
                    when {
                        last != null && usable.none { it.familyId == last } -> openFamily(uid, last, null, owner = false, usable)
                        pick != null -> openFamily(uid, pick.familyId, null, owner = pick.role == "OWNER", usable)
                        // BC-ELIG-01: conversion copy only from the server's status (D-Y4, CM-ELIG-05).
                        r.value.child != null -> ui = FamilyUi.NoFamily(child = true)
                        else -> ui = FamilyUi.NoFamily(conversion = Conversion.showConversion(r.value.status))
                    }
                }
                else -> if (last != null) {
                    openFamily(uid, last, null, owner = prefs.getBoolean(ownerKey(uid), false), emptyList())
                } else {
                    ui = FamilyUi.NoFamily(message = "Can't reach the service. Try again.", child = prefs.getBoolean(childKey(uid), false))
                }
            }
        }
    }

    fun retryResolve() = resume()

    /** R1b: create a family with its name (the name is required in the app). */
    fun createFamily(rawName: String) {
        val uid = auth.currentUser?.uid ?: return
        val name = rawName.trim()
        if (!validDisplayName(name)) {
            ui = FamilyUi.NoFamily(message = "Give the family a name of 1 to 50 characters.", conversion = noFamilyConversion())
            return
        }
        val opId = pendingCreateOpId ?: UUID.randomUUID().toString().also { pendingCreateOpId = it }
        val conversion = noFamilyConversion()
        ui = FamilyUi.NoFamily(busy = true, conversion = conversion)
        backend.createFamily(opId, name) { r ->
            when (r) {
                is CallResult.Ok -> {
                    pendingCreateOpId = null
                    remember(uid, r.value.familyId)
                    resolveFamily(uid)
                }
                is CallResult.Rejected -> ui = FamilyUi.NoFamily(message = createRefusalMessage(r), conversion = conversion)
                else -> ui = FamilyUi.NoFamily(message = "Couldn't create the family: ${describe(r)}", conversion = conversion)
            }
        }
    }

    private fun noFamilyConversion(): Boolean = (ui as? FamilyUi.NoFamily)?.conversion == true

    private fun createRefusalMessage(r: CallResult.Rejected): String = when (r.code) {
        "OWNER_ALREADY_HAS_FAMILY" -> "This account already owns a family."
        Conversion.SUBSCRIPTION_REQUIRED -> Conversion.PAID_PLANS_NOT_AVAILABLE // D-Y2
        else -> "Couldn't create the family: ${describe(r)}"
    }

    /**
     * BC-ELIG-01 (D-Y1): "Start your own family" from Settings for a member who owns no family. Stays on
     * the current family; opens the new one on success. The server decides (trial, or D-Y2 refusal).
     */
    fun startOwnFamily(rawName: String) {
        val uid = auth.currentUser?.uid ?: return
        val current = ui as? FamilyUi.InFamily ?: return
        val name = rawName.trim()
        if (!validDisplayName(name)) {
            ui = current.copy(message = "Give the family a name of 1 to 50 characters.")
            return
        }
        val opId = pendingCreateOpId ?: UUID.randomUUID().toString().also { pendingCreateOpId = it }
        ui = current.copy(busy = true, message = null)
        backend.createFamily(opId, name) { r ->
            val now = ui as? FamilyUi.InFamily
            when (r) {
                is CallResult.Ok -> {
                    pendingCreateOpId = null
                    remember(uid, r.value.familyId)
                    resolveFamily(uid)
                }
                is CallResult.Rejected -> if (now != null) ui = now.copy(busy = false, message = createRefusalMessage(r))
                else -> if (now != null) ui = now.copy(busy = false, message = "Couldn't create the family: ${describe(r)}")
            }
        }
    }

    /** Opens another family from the picker (AC-6). */
    fun switchFamily(fid: String) {
        val uid = auth.currentUser?.uid ?: return
        val current = ui as? FamilyUi.InFamily ?: return
        if (fid == familyId) return
        val target = current.families.firstOrNull { it.familyId == fid } ?: return
        openFamily(uid, fid, null, owner = target.role == "OWNER", current.families)
    }

    fun showPage(page: FamilyPage) {
        val current = ui as? FamilyUi.InFamily ?: return
        ui = current.copy(page = page, message = null)
        when (page) {
            FamilyPage.MEMBERS -> {
                loadMembers()
                if (current.isOwner) loadChildren()
            }
            FamilyPage.INVITE -> if (current.invite == null) createInvite()
            else -> Unit
        }
    }

    /** [then] is shown once the refreshed list arrives (R2: the outcome of a removal survives the reload). */
    private fun loadMembers(then: String? = null) {
        val fid = familyId ?: return
        backend.listMembers(fid) { r ->
            val current = ui as? FamilyUi.InFamily ?: return@listMembers
            if (familyId != fid) return@listMembers
            ui = when (r) {
                is CallResult.Ok -> current.copy(members = r.value, busy = false, message = then)
                else -> current.copy(message = "Couldn't load the members: ${describe(r)}")
            }
        }
    }

    /** Owner only (the server refuses anyone else). A new, single-use code each time. */
    fun createInvite() {
        val fid = familyId ?: return
        val opId = pendingInviteOpId ?: UUID.randomUUID().toString().also { pendingInviteOpId = it }
        (ui as? FamilyUi.InFamily)?.let { ui = it.copy(busy = true, invite = null, message = null) }
        backend.createInvite(opId, fid, familyEpoch) { r ->
            val current = ui as? FamilyUi.InFamily ?: return@createInvite
            ui = when (r) {
                is CallResult.Ok -> {
                    pendingInviteOpId = null
                    current.copy(busy = false, invite = r.value, message = null)
                }
                else -> current.copy(busy = false, message = "Couldn't create an invite: ${describe(r)}")
            }
        }
    }

    // ---- WP-A Slice 2: Invite your child and parental management (owner) ------------------------

    fun loadChildren() {
        backend.listChildren { r ->
            val current = ui as? FamilyUi.InFamily ?: return@listChildren
            if (r is CallResult.Ok) ui = current.copy(children = r.value)
        }
    }

    fun showInviteChild() {
        val current = ui as? FamilyUi.InFamily ?: return
        ui = current.copy(page = FamilyPage.INVITE_CHILD, childCode = null, message = null)
    }

    /** The five approved inputs (name, email, age group, declaration, the consent step shown on the page). */
    fun inviteChild(rawName: String, email: String, ageGroup: String?, declared: Boolean) {
        val current = ui as? FamilyUi.InFamily ?: return
        val fid = familyId ?: return
        val name = rawName.trim()
        if (!validDisplayName(name) || !ChildAccounts.validEmail(email) || ageGroup == null || !declared) {
            ui = current.copy(message = ChildCopy.NEED_NAME_EMAIL_DECLARATION)
            return
        }
        val key = listOf(name, email.trim().lowercase(), ageGroup).joinToString("|")
        val opId = pendingChildInvite?.takeIf { it.first == key }?.second ?: UUID.randomUUID().toString()
        pendingChildInvite = key to opId
        ui = current.copy(busy = true, message = null, childCode = null)
        backend.inviteChild(opId, fid, familyEpoch, name, email, ageGroup) { r ->
            val now = ui as? FamilyUi.InFamily ?: return@inviteChild
            when (r) {
                is CallResult.Ok -> {
                    pendingChildInvite = null
                    ui = now.copy(busy = false, childCode = name to r.value)
                    loadChildren()
                }
                is CallResult.Rejected ->
                    ui = now.copy(busy = false, message = if (r.code == "CONSENT_METHOD_UNAVAILABLE") ChildCopy.UNAVAILABLE else "Couldn't invite $name: ${r.code}")
                else -> ui = now.copy(busy = false, message = UNREACHABLE)
            }
        }
    }

    fun issueChildCode(child: ChildSummary) {
        val current = ui as? FamilyUi.InFamily ?: return
        val name = child.name ?: "your child"
        ui = current.copy(busy = true, message = null)
        backend.issueChildCode(UUID.randomUUID().toString(), child.childRef) { r ->
            val now = ui as? FamilyUi.InFamily ?: return@issueChildCode
            ui = when (r) {
                is CallResult.Ok -> now.copy(busy = false, page = FamilyPage.INVITE_CHILD, childCode = name to r.value.copy(rejoin = child.awaitingRejoin))
                is CallResult.Rejected -> now.copy(busy = false, message = "Couldn't get a new code: ${r.code}")
                else -> now.copy(busy = false, message = UNREACHABLE)
            }
            loadChildren()
        }
    }

    fun requestChildAction(child: ChildSummary, delete: Boolean) {
        if (childPrompt?.busy == true) return
        childPrompt = ChildActionPrompt(delete, child)
    }

    /** WP-A Slice 4: Invite again, confirmed with the guardian's password like removal and deletion. */
    fun requestChildReinvite(child: ChildSummary) {
        if (childPrompt?.busy == true) return
        childPrompt = ChildActionPrompt(delete = false, child = child, reinvite = true)
    }

    fun cancelChildAction() {
        if (childPrompt?.busy != true) childPrompt = null
    }

    /** The guardian re-enters their password (a fresh sign-in: both commands need one within 5 minutes). */
    fun confirmChildAction(password: String) {
        val prompt = childPrompt ?: return
        if (prompt.busy) return
        val user = auth.currentUser ?: return
        val email = user.email
        if (email.isNullOrBlank() || password.isEmpty()) {
            childPrompt = prompt.copy(message = "Enter your password to confirm.")
            return
        }
        childPrompt = prompt.copy(busy = true, message = null)
        val name = prompt.child.name ?: "your child"
        user.reauthenticate(EmailAuthProvider.getCredential(email, password)).addOnCompleteListener(mainExecutor) { t ->
            if (!t.isSuccessful) {
                childPrompt = prompt.copy(busy = false, message = authMessage(t.exception))
                return@addOnCompleteListener
            }
            user.getIdToken(true).addOnCompleteListener(mainExecutor) {
                val opId = UUID.randomUUID().toString()
                val finish: (String?) -> Unit = { outcome ->
                    childPrompt = null
                    (ui as? FamilyUi.InFamily)?.let { ui = it.copy(message = outcome) }
                    loadChildren()
                    loadMembers(then = outcome)
                }
                if (prompt.reinvite) {
                    val fid = familyId
                    if (fid == null) {
                        childPrompt = prompt.copy(busy = false, message = UNREACHABLE)
                        return@addOnCompleteListener
                    }
                    backend.reinviteChild(opId, prompt.child.childRef, fid, familyEpoch) { r ->
                        when (r) {
                            is CallResult.Ok -> {
                                childPrompt = null
                                (ui as? FamilyUi.InFamily)?.let { ui = it.copy(busy = false, message = null, page = FamilyPage.INVITE_CHILD, childCode = name to r.value) }
                                loadChildren()
                            }
                            is CallResult.Rejected ->
                                childPrompt = prompt.copy(busy = false, message = if (r.code == "CONSENT_METHOD_UNAVAILABLE") ChildCopy.UNAVAILABLE else "Couldn't invite $name again: ${r.code}")
                            else -> childPrompt = prompt.copy(busy = false, message = UNREACHABLE)
                        }
                    }
                } else if (prompt.delete) {
                    backend.deleteChild(opId, prompt.child.childRef) { r ->
                        when (r) {
                            is CallResult.Ok -> finish(if (r.value == "IN_PROGRESS") ChildCopy.deleting(name) else ChildCopy.deleted(name))
                            is CallResult.Rejected -> childPrompt = prompt.copy(busy = false, message = "Couldn't delete the account: ${r.code}")
                            else -> childPrompt = prompt.copy(busy = false, message = UNREACHABLE)
                        }
                    }
                } else {
                    backend.withdrawChild(opId, prompt.child.childRef) { r ->
                        when (r) {
                            is CallResult.Ok -> finish(ChildCopy.removed(name))
                            is CallResult.Rejected -> childPrompt = prompt.copy(busy = false, message = "Couldn't remove access: ${r.code}")
                            else -> childPrompt = prompt.copy(busy = false, message = UNREACHABLE)
                        }
                    }
                }
            }
        }
    }

    /** WP-A Slice 2: the share text for a child setup code (no link; the child types it in the app). */
    fun childShareText(name: String, code: String, rejoin: Boolean = false): String =
        if (rejoin) {
            "$name, here's your Bailey's Cart setup code: ${InviteCodes.format(code)}. Sign in to your account, tap \"${ChildCopy.REJOIN_ENTRY}\" and enter it. It works once and expires in 48 hours."
        } else {
            "$name, here's your Bailey's Cart setup code: ${InviteCodes.format(code)}. Open the app, tap \"${ChildCopy.SETUP_ENTRY}\" and enter it with your email address. It works once and expires in 48 hours."
        }

    /**
     * WP-A Slice 4: a child account in no family, signed in to its own account, enters the rejoin code from its
     * guardian (children.rejoin). The server binds the code to this account only; nothing else changes.
     */
    fun rejoinFamily(rawCode: String) {
        val uid = auth.currentUser?.uid ?: return
        val code = ChildAccounts.normalizeCode(rawCode)
        if (code == null) {
            ui = FamilyUi.NoFamily(child = true, message = ChildCopy.SETUP_INVALID)
            return
        }
        ui = FamilyUi.NoFamily(busy = true, child = true)
        backend.rejoinChild(UUID.randomUUID().toString(), code) { r ->
            when (r) {
                is CallResult.Ok -> resolveFamily(uid)
                is CallResult.Rejected -> ui = FamilyUi.NoFamily(child = true, message = ChildAccounts.redeemRefusal(r.code))
                else -> ui = FamilyUi.NoFamily(child = true, message = UNREACHABLE)
            }
        }
    }

    /** The share text for an invite: the link when this build has one, and always the code. */
    fun shareText(invite: InviteIssued): String {
        val code = InviteCodes.format(invite.code)
        val family = (ui as? FamilyUi.InFamily)?.familyName ?: "our family"
        val link = inviteLinks?.linkFor(invite.code)
        return buildString {
            append("Join $family on Bailey's Cart.")
            if (link != null) append(" Open this link on your phone: $link")
            append(" Or enter this code in the app: $code. It works once and expires in 48 hours.")
        }
    }

    // ---- joining (R1b) -----------------------------------------------------------------------

    /** An invite link that opened the app. Previewed once the account can (never joined automatically). */
    fun offerLink(link: String) {
        val user = auth.currentUser
        if (user == null || user.displayName.isNullOrBlank()) {
            pendingLink = link
            if (user == null) ui = FamilyUi.SignedOut(message = "Sign in or create an account to see your invitation.")
            return
        }
        joinFlow.offerLink(link)
    }

    fun offerCode(raw: String) = joinFlow.offerCode(raw)

    /** The Paste button: [read] reads the clipboard, only now (never without a tap). */
    fun pasteCode(read: () -> String?) = joinFlow.pasteTapped(read)

    fun confirmJoin() = joinFlow.confirmJoin()

    fun cancelJoin() = joinFlow.cancel()

    private fun onJoinState(state: JoinState) {
        join = state
        if (state is JoinState.Joined) {
            val uid = auth.currentUser?.uid ?: return
            remember(uid, state.family.familyId)
            joinFlow.cancel()
            resolveFamily(uid)
        }
    }

    // ---- open family -------------------------------------------------------------------------

    private fun remember(uid: String, fid: String) {
        prefs.edit {
            putString(lastFamilyKey(uid), fid)
            putStringSet(familiesKey(uid), prefs.getStringSet(familiesKey(uid), emptySet()).orEmpty() + fid)
        }
    }

    private fun openFamily(uid: String, fid: String, epoch: Long?, owner: Boolean, families: List<SessionFamily>) {
        closeEngine()
        familyId = fid
        familyEpoch = epoch ?: 1
        isOwner = owner
        prefs.edit {
            putString(lastFamilyKey(uid), fid)
            putBoolean(ownerKey(uid), owner)
            putStringSet(familiesKey(uid), prefs.getStringSet(familiesKey(uid), emptySet()).orEmpty() + fid)
        }
        val name = families.firstOrNull { it.familyId == fid }?.displayName
        trialAcknowledged = acks.acknowledged(uid, fid)
        val child = childAccount != null || prefs.getBoolean(childKey(uid), false)
        ui = FamilyUi.InFamily(EngineScreen.Opening, owner, familyName = name, families = families, isChild = child)
        val e = FamilySyncEngine(
            uid = uid,
            familyId = fid,
            epochHint = epoch,
            stores = stores,
            backend = CallableBackend(getApplication(), FamilySyncRuntime.serial),
            hub = FirestoreListHub(getApplication(), FamilySyncRuntime.serial),
            serial = FamilySyncRuntime.serial,
            scheduler = FamilySyncRuntime.scheduler,
            clock = familyEnvironment()::nowMillis,
            publish = { screen -> main.post { onEngineScreen(uid, screen) } },
            trace = FamilySyncRuntime::trace,
            initialAccess = loadAccess(uid, fid),
            onAccess = { state -> saveAccess(uid, fid, state) },
            elapsed = SystemClock::elapsedRealtime,
        )
        engine = e
        e.start()
        if (visible) e.onVisible()
    }

    private fun onEngineScreen(uid: String, screen: EngineScreen) {
        if (engine == null) return
        if (screen is EngineScreen.Revoked) {
            val fid = familyId
            prefs.edit {
                remove(lastFamilyKey(uid))
                remove(ownerKey(uid))
                // WP-B (CM-DES-04): revocation also ends this family's saved access state, as leaving does.
                if (fid != null) {
                    remove(accessKey(uid, fid) + ":ro")
                    remove(accessKey(uid, fid) + ":until")
                }
            }
            if (fid != null) acks.forgetFamily(uid, fid)
            val name = (ui as? FamilyUi.InFamily)?.familyName
            closeEngine()
            ui = FamilyUi.Revoked(screen.unsent, screen.outcome, screen.reason, name)
            return
        }
        val current = ui as? FamilyUi.InFamily ?: return
        ui = current.copy(screen = screen)
    }

    fun acknowledgeRevoked() = resume()

    /**
     * WP-B: "View My Shopping List", or Back, on the trial-ended message. Stored only on this device, for this
     * account and family; nothing is sent. Opens the shopping list.
     */
    fun acknowledgeTrialEnded() {
        val uid = auth.currentUser?.uid ?: return
        val fid = familyId ?: return
        acks.acknowledge(uid, fid)
        trialAcknowledged = true
        showPage(FamilyPage.LIST)
    }

    // ---- list ----------------------------------------------------------------------------------

    /** Returns an error message, or null when the item was queued (or refused as read-only, shown by the engine). */
    fun add(raw: String, category: Category = Category.MISC): String? = when (val v = ItemName.validate(raw)) {
        is NameValidation.Valid -> {
            engine?.add(v.name, category)
            null
        }
        is NameValidation.Invalid -> "That name can't be used."
    }

    /**
     * BC-UX-01: Edit sends only what changed from [current]. Returns an error message, or null when
     * the change was queued (or there was nothing to change).
     */
    fun edit(current: ProjectedItem, rawName: String, category: Category): String? {
        val name = when (val v = ItemName.validate(rawName)) {
            is NameValidation.Valid -> v.name
            is NameValidation.Invalid -> return "That name can't be used."
        }
        val (changedName, changedCategory) = ShoppingList.editPatch(current, name, category)
        if (changedName != null || changedCategory != null) engine?.edit(current.itemId, changedName, changedCategory)
        return null
    }

    /** BC-UX-01: unchecking a purchased item puts the same item back in its department. */
    fun putBack(itemId: ItemId) {
        engine?.putBack(itemId)
    }

    /** BC-UX-01: Clear purchased items, after the person confirmed. */
    fun clearPurchased() {
        engine?.clearPurchased()
    }

    fun setChecked(itemId: ItemId, checked: Boolean) {
        engine?.setChecked(itemId, checked)
    }

    fun delete(itemId: ItemId) {
        engine?.delete(itemId)
    }

    private fun closeEngine() {
        engine?.close()
        engine = null
        familyId = null
    }

    override fun onCleared() {
        FamilySyncRuntime.trace("op=VM_CLEARED")
        closeEngine()
    }

    /** R1b: the last confirmed access for (account, family), so edits stay refused offline after a restart. */
    private fun loadAccess(uid: String, fid: String): AccessState {
        val key = accessKey(uid, fid)
        if (!prefs.contains("$key:ro")) return AccessState.UNKNOWN
        val until = prefs.getLong("$key:until", -1L).takeIf { it >= 0 }
        return AccessState(prefs.getBoolean("$key:ro", false), until)
    }

    private fun saveAccess(uid: String, fid: String, state: AccessState) {
        val key = accessKey(uid, fid)
        prefs.edit {
            putBoolean("$key:ro", state.readOnly)
            if (state.writableUntilMillis != null) putLong("$key:until", state.writableUntilMillis) else remove("$key:until")
        }
    }

    private fun describe(r: CallResult<*>): String = when (r) {
        is CallResult.Ok -> "OK"
        is CallResult.Rejected -> r.code
        CallResult.Unauthenticated -> "UNAUTHENTICATED"
        CallResult.Unreachable -> "the service can't be reached"
    }

    private companion object {
        const val PREFS = "bc_family"
        const val UNREACHABLE = "Can't reach the service. Check your connection and try again."

        /** The client copy of the server's PL-5 rule (the server decides). */
        private val FORBIDDEN = Regex("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Cs}]")

        fun validDisplayName(name: String): Boolean =
            name.isNotEmpty() && name.codePointCount(0, name.length) <= 50 && !FORBIDDEN.containsMatchIn(name)

        /** The family ID only (no list data): which saved store to open while offline. */
        fun lastFamilyKey(uid: String) = "lastFamily:" + EncryptedFamilyStore.accountPrefsKey(uid)

        fun ownerKey(uid: String) = "owner:" + EncryptedFamilyStore.accountPrefsKey(uid)

        /** WP-A Slice 2: this account is a child account (keeps the restrictions offline). */
        fun childKey(uid: String) = "child:" + EncryptedFamilyStore.accountPrefsKey(uid)

        /** WP-A Slice 2: this device saw an under-18 answer; "Join your family!" replaces the create form (RD-7). */
        const val AGE_REFUSED_KEY = "ageScreenRefused"

        /** Every family store this account opened on this device: all are purged at sign-out (D11-3). */
        fun familiesKey(uid: String) = "families:" + EncryptedFamilyStore.accountPrefsKey(uid)

        /** R1b: per (account, family); neither raw identifier appears in the key. */
        fun accessKey(uid: String, fid: String) = "access:" + EncryptedFamilyStore.accountPrefsKey("$uid|$fid")
    }
}

/** WP-B: [PrefsPort] over the app's SharedPreferences (one apply per edit). */
private class SharedPrefsPort(private val prefs: android.content.SharedPreferences) : PrefsPort {
    override fun getBoolean(key: String): Boolean = prefs.getBoolean(key, false)

    override fun getStringSet(key: String): Set<String> = prefs.getStringSet(key, emptySet()).orEmpty().toSet()

    override fun edit(block: PrefsEditor.() -> Unit) = prefs.edit {
        val editor = this
        object : PrefsEditor {
            override fun putBoolean(key: String, value: Boolean) {
                editor.putBoolean(key, value)
            }

            override fun putStringSet(key: String, value: Set<String>) {
                editor.putStringSet(key, value)
            }

            override fun remove(key: String) {
                editor.remove(key)
            }
        }.block()
    }
}
