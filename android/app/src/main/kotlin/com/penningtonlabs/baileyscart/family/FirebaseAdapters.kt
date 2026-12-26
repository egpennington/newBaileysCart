package com.penningtonlabs.baileyscart.family

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.firestore.DocumentSnapshot
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.FirebaseFirestoreException
import com.google.firebase.firestore.MetadataChanges
import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.ItemCommand
import com.penningtonlabs.baileyscart.core.model.offline.ItemId
import com.penningtonlabs.baileyscart.core.model.offline.OutboxOperation
import com.penningtonlabs.baileyscart.core.model.offline.ServerItem
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.util.concurrent.Executor

/**
 * Callables over the callable HTTP protocol directly (POST `{"data": ...}` with the Auth ID token as
 * a Bearer token; the reply is `{"result": ...}` or `{"error": {status, message, details}}`). The
 * firebase-functions SDK is deliberately not used: it requires firebase-iid, which contacts Google's
 * Installations service. BC-PLAY-READY-01 R1a: the URL and App Check come from the build type's
 * [FamilyEnvironment]; when App Check is required and no token is available, nothing is sent and the
 * result is Unreachable (no server decision, bounded retry).
 * Every callback is delivered on [callbacks]; network I/O runs on [FamilySyncRuntime.io].
 */
class CallableBackend(context: Context, private val callbacks: Executor) : FamilyBackend, AccountBackend, ChildBackend {
    private val app: FirebaseApp = FamilyFirebase.app(context)
    private val env: FamilyEnvironment = FamilyFirebase.environment
    private val auth = FirebaseAuth.getInstance(app)

    override fun getSession(done: (CallResult<List<SessionFamily>>) -> Unit) =
        call("accountGetSession", mapOf("apiVersion" to API_VERSION), done) { data -> parseSession(data).families }

    override fun getSessionInfo(done: (CallResult<SessionInfo>) -> Unit) =
        callTimed("accountGetSession", mapOf("apiVersion" to API_VERSION), done) { data, serverTime ->
            // WP-B: the envelope's serverTime, for the owner's skew-corrected trial estimate.
            parseSession(data).copy(serverTimeMillis = serverTime?.let(::instantMillis))
        }

    // ---- WP-A Slice 2: server registration and child accounts ----------------------------------

    override fun register(opId: String, dateOfBirth: String, email: String, password: String, done: (CallResult<Unit>) -> Unit) =
        callPublic(
            "accountRegister",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "dateOfBirth" to dateOfBirth, "email" to email.trim(), "password" to password),
            done,
        ) { }

    override fun redeemChild(opId: String, code: String, email: String, password: String, done: (CallResult<Unit>) -> Unit) =
        callPublic(
            "childrenRedeem",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "code" to code, "email" to email.trim(), "password" to password),
            done,
        ) { }

    override fun activateChild(opId: String, done: (CallResult<FamilyRef>) -> Unit) =
        call("childrenActivate", mapOf("apiVersion" to API_VERSION, "opId" to opId), done) { data -> familyRef(data) }

    override fun inviteChild(opId: String, familyId: String, familyEpoch: Long, name: String, email: String, ageGroup: String, done: (CallResult<ChildCodeIssued>) -> Unit) =
        call(
            "childrenInvite",
            mapOf(
                "apiVersion" to API_VERSION, "opId" to opId, "familyId" to familyId, "familyEpoch" to familyEpoch,
                "childName" to name, "email" to email.trim(), "ageGroup" to ageGroup, "guardianDeclaration" to true,
            ),
            done,
        ) { data -> ChildAccounts.parseCode(data, ::instantMillis) ?: throw IllegalStateException("bad reply") }

    override fun issueChildCode(opId: String, childRef: String, done: (CallResult<ChildCodeIssued>) -> Unit) =
        call("childrenIssueCode", mapOf("apiVersion" to API_VERSION, "opId" to opId, "childRef" to childRef), done) { data ->
            ChildAccounts.parseCode(data, ::instantMillis) ?: throw IllegalStateException("bad reply")
        }

    override fun listChildren(done: (CallResult<List<ChildSummary>>) -> Unit) =
        call("childrenList", mapOf("apiVersion" to API_VERSION), done) { data -> ChildAccounts.parseChildren(data) }

    override fun withdrawChild(opId: String, childRef: String, done: (CallResult<Unit>) -> Unit) =
        call("childrenWithdraw", mapOf("apiVersion" to API_VERSION, "opId" to opId, "childRef" to childRef), done) { }

    override fun reinviteChild(opId: String, childRef: String, familyId: String, familyEpoch: Long, done: (CallResult<ChildCodeIssued>) -> Unit) =
        call(
            "childrenReinvite",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "childRef" to childRef, "familyId" to familyId, "familyEpoch" to familyEpoch),
            done,
        ) { data -> ChildAccounts.parseCode(data, ::instantMillis)?.copy(rejoin = true) ?: throw IllegalStateException("bad reply") }

    override fun rejoinChild(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit) =
        call("childrenRejoin", mapOf("apiVersion" to API_VERSION, "opId" to opId, "code" to code), done) { data -> familyRef(data) }

    override fun deleteChild(opId: String, childRef: String, done: (CallResult<String>) -> Unit) =
        call("childrenDelete", mapOf("apiVersion" to API_VERSION, "opId" to opId, "childRef" to childRef), done) { data ->
            data["deletion"] as? String ?: "NO_ACCOUNT"
        }

    /**
     * WP-A Slice 2: a callable for which nobody is signed in yet (account.register, children.redeem). No ID
     * token is sent; App Check is still required where the build requires it (never an unattested call).
     */
    private fun <T> callPublic(name: String, body: Map<String, Any>, done: (CallResult<T>) -> Unit, parse: (Map<*, *>) -> T) {
        FamilySyncRuntime.io.execute {
            env.appCheckToken(app, FamilySyncRuntime.io) { appCheck ->
                val result: CallResult<T> = if (env.appCheckRequired && appCheck == null) {
                    CallResult.Unreachable
                } else {
                    post(name, null, appCheck, body) { data, _ -> parse(data) }
                }
                finish(name, result, done)
            }
        }
    }

    override fun confirmEmail(opId: String, done: (CallResult<Int>) -> Unit) =
        call("accountConfirmEmail", mapOf("apiVersion" to API_VERSION, "opId" to opId), done) { data ->
            (data["bound"] as? Number)?.toInt() ?: 0
        }

    override fun createFamily(opId: String, displayName: String?, done: (CallResult<FamilyRef>) -> Unit) =
        call(
            "familiesCreate",
            mapOf(
                "apiVersion" to API_VERSION,
                "opId" to opId,
                "payload" to (if (displayName != null) mapOf("displayName" to displayName) else emptyMap<String, Any>()),
            ),
            done,
            ::familyRef,
        )

    override fun createInvite(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<InviteIssued>) -> Unit) =
        call(
            "invitesCreate",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "familyId" to familyId, "familyEpoch" to familyEpoch),
            done,
        ) { data ->
            InviteIssued(
                code = data["code"] as? String ?: throw IllegalStateException("no invite code"),
                expiresAtMillis = (data["expiresAt"] as? String)?.let(::instantMillis),
            )
        }

    override fun setProfile(opId: String, displayName: String, done: (CallResult<String>) -> Unit) =
        call(
            "accountSetProfile",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "payload" to mapOf("displayName" to displayName)),
            done,
        ) { data -> data["displayName"] as? String ?: throw IllegalStateException("no displayName") }

    override fun listMembers(familyId: String, done: (CallResult<List<Member>>) -> Unit) =
        call("membersList", mapOf("apiVersion" to API_VERSION, "familyId" to familyId), done) { data ->
            (data["members"] as? List<*>).orEmpty().mapNotNull { row ->
                val m = row as? Map<*, *> ?: return@mapNotNull null
                Member(
                    m["displayName"] as? String,
                    m["role"] as? String ?: return@mapNotNull null,
                    m["isSelf"] == true,
                    memberRef = m["memberRef"] as? String,
                )
            }
        }

    override fun previewInvite(code: String, done: (CallResult<InvitePreview>) -> Unit) =
        call("invitesPreview", mapOf("apiVersion" to API_VERSION, "code" to code), done) { data ->
            InvitePreview(
                familyName = data["familyName"] as? String,
                inviterName = data["inviterName"] as? String,
                expiresAtMillis = (data["expiresAt"] as? String)?.let(::instantMillis),
            )
        }

    override fun acceptInvite(opId: String, code: String, done: (CallResult<FamilyRef>) -> Unit) =
        call("invitesAccept", mapOf("apiVersion" to API_VERSION, "opId" to opId, "code" to code), done, ::familyRef)

    override fun send(familyId: String, op: OutboxOperation, done: (CallResult<Long>) -> Unit) {
        val base = mapOf(
            "apiVersion" to API_VERSION,
            "opId" to op.opId.value,
            "familyId" to familyId,
            "familyEpoch" to op.epoch.value,
            "itemId" to op.command.itemId.value,
        ) + (
            // BC-RET-01 contract amendment: the original creation time, unchanged on every retry. An operation
            // without one is never dispatched (it expires first); if one were, the server refuses it (MISSING).
            op.createdAtMillis?.let { mapOf("operationCreatedAtMs" to it) } ?: emptyMap()
        )
        val (name, body) = when (val c = op.command) {
            is ItemCommand.Add -> "itemsAdd" to base + mapOf("name" to c.name.display, "category" to c.category.name)
            is ItemCommand.Edit -> "itemsEdit" to base + mapOf(
                "patch" to buildMap {
                    c.name?.let { put("name", it.display) }
                    c.category?.let { put("category", it.name) }
                    c.checked?.let { put("checked", it) }
                },
            )
            is ItemCommand.Delete -> "itemsDelete" to if (c.ifChecked) base + mapOf("ifChecked" to true) else base
            is ItemCommand.UndoDelete -> "itemsUndoDelete" to base + mapOf("deleteOpId" to c.deleteOpId.value)
        }
        call(name, body, done) { data -> (data["rev"] as? Number)?.toLong() ?: throw IllegalStateException("no rev") }
    }

    // ---- R2 (A3-PLAY R2 amendment) ----

    override fun leaveFamily(opId: String, familyId: String, familyEpoch: Long, done: (CallResult<Unit>) -> Unit) =
        call(
            "membersLeave",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "familyId" to familyId, "familyEpoch" to familyEpoch),
            done,
        ) { }

    override fun removeMember(opId: String, familyId: String, familyEpoch: Long, memberRef: String, done: (CallResult<Unit>) -> Unit) =
        call(
            "membersRemove",
            mapOf("apiVersion" to API_VERSION, "opId" to opId, "familyId" to familyId, "familyEpoch" to familyEpoch, "memberRef" to memberRef),
            done,
        ) { }

    override fun deleteAccount(opId: String, done: (CallResult<AccountDeletion>) -> Unit) =
        call("accountDelete", mapOf("apiVersion" to API_VERSION, "opId" to opId), done) { data ->
            if (data["deletion"] == "COMPLETED") AccountDeletion.COMPLETED else AccountDeletion.IN_PROGRESS
        }

    override fun refreshToken(done: (Boolean) -> Unit) {
        val user = auth.currentUser
        if (user == null) {
            callbacks.execute { done(false) }
            return
        }
        user.getIdToken(true).addOnCompleteListener(callbacks) { done(it.isSuccessful) }
    }

    private fun <T> call(
        name: String,
        body: Map<String, Any>,
        done: (CallResult<T>) -> Unit,
        parse: (Map<*, *>) -> T,
    ) = callTimed(name, body, done) { data, _ -> parse(data) }

    /** WP-B: [call], with the success envelope's `serverTime` (null when absent) given to [parse]. */
    private fun <T> callTimed(
        name: String,
        body: Map<String, Any>,
        done: (CallResult<T>) -> Unit,
        parse: (Map<*, *>, String?) -> T,
    ) {
        val user = auth.currentUser
        if (user == null) {
            callbacks.execute { done(CallResult.Unauthenticated) }
            return
        }
        user.getIdToken(false).addOnCompleteListener(FamilySyncRuntime.io) { t ->
            val token = if (t.isSuccessful) t.result?.token else null
            // No token (for example offline with an expired token): no server decision.
            if (token == null) {
                finish(name, CallResult.Unreachable, done)
                return@addOnCompleteListener
            }
            env.appCheckToken(app, FamilySyncRuntime.io) { appCheck ->
                val result: CallResult<T> = if (env.appCheckRequired && appCheck == null) {
                    CallResult.Unreachable // never send an unattested call; retried with backoff
                } else {
                    post(name, token, appCheck, body, parse)
                }
                finish(name, result, done)
            }
        }
    }

    private fun <T> finish(name: String, result: CallResult<T>, done: (CallResult<T>) -> Unit) {
        // Outcome class only: no request data, names, tokens or uids.
        FamilySyncRuntime.trace("op=CALL name=$name result=${traceOf(result)}")
        callbacks.execute { done(result) }
    }

    private fun <T> post(name: String, token: String?, appCheck: String?, body: Map<String, Any>, parse: (Map<*, *>, String?) -> T): CallResult<T> {
        val conn = try {
            env.callableUrl(name).openConnection() as HttpURLConnection
        } catch (_: IOException) {
            return CallResult.Unreachable
        }
        return try {
            conn.requestMethod = "POST"
            conn.connectTimeout = TIMEOUT_MS
            conn.readTimeout = TIMEOUT_MS
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            if (token != null) conn.setRequestProperty("Authorization", "Bearer $token")
            if (appCheck != null) conn.setRequestProperty("X-Firebase-AppCheck", appCheck)
            conn.outputStream.use { it.write(JSONObject(mapOf("data" to body)).toString().toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) }
            resultOfTimed(status, text?.let(::parseJson), parse)
        } catch (_: IOException) {
            CallResult.Unreachable
        } finally {
            conn.disconnect()
        }
    }

    private fun familyRef(data: Map<*, *>): FamilyRef = FamilyRef(
        data["familyId"] as? String ?: throw IllegalStateException("no familyId"),
        (data["familyEpoch"] as? Number)?.toLong() ?: throw IllegalStateException("no familyEpoch"),
    )

    companion object {
        const val API_VERSION = "v0.4"

        private const val TIMEOUT_MS = 15_000

        private fun traceOf(r: CallResult<*>): String = when (r) {
            is CallResult.Rejected -> "Rejected code=${r.code}"
            else -> r::class.simpleName ?: "?"
        }

        /** JSON text to plain Kotlin maps and lists; null when it is not a JSON object. */
        private fun parseJson(text: String): Map<*, *>? = try {
            plain(JSONObject(text)) as? Map<*, *>
        } catch (_: Exception) {
            null
        }

        private fun plain(v: Any?): Any? = when (v) {
            is JSONObject -> v.keys().asSequence().associateWith { plain(v.opt(it)) }
            is JSONArray -> (0 until v.length()).map { plain(v.opt(it)) }
            JSONObject.NULL -> null
            else -> v
        }

        /**
         * Map one callable HTTP reply. Only an API v0.4 rejection envelope (HttpsError details) is a
         * server decision; everything else is Unreachable or Unauthenticated, never a revocation.
         */
        internal fun <T> resultOf(status: Int, json: Map<*, *>?, parse: (Map<*, *>) -> T): CallResult<T> =
            resultOfTimed(status, json) { payload, _ -> parse(payload) }

        /** WP-B: [resultOf], also giving [parse] the success envelope's `serverTime` (null when absent). */
        internal fun <T> resultOfTimed(status: Int, json: Map<*, *>?, parse: (Map<*, *>, String?) -> T): CallResult<T> {
            if (json == null) return CallResult.Unreachable
            if (status in 200..299) {
                val envelope = json["result"] as? Map<*, *> ?: return CallResult.Unreachable
                val payload = envelope["data"] as? Map<*, *> ?: return CallResult.Unreachable
                return try {
                    CallResult.Ok(parse(payload, envelope["serverTime"] as? String))
                } catch (_: Exception) {
                    CallResult.Rejected("CLIENT_PARSE_FAILED", retryable = false)
                }
            }
            val error = json["error"] as? Map<*, *> ?: return CallResult.Unreachable
            val rejection = (error["details"] as? Map<*, *>)?.get("error") as? Map<*, *>
            val code = rejection?.get("code") as? String
            if (code != null) {
                if (code == "UNAUTHENTICATED") return CallResult.Unauthenticated
                return CallResult.Rejected(code, rejection["retryable"] == true)
            }
            // No envelope: a proxy, a timeout page or an emulator that is not ready. No decision.
            return if (error["status"] == "UNAUTHENTICATED") CallResult.Unauthenticated else CallResult.Unreachable
        }
    }
}

/** Firestore listeners on the read model (Rev 2 section 1). Events are delivered on [callbacks]. */
class FirestoreListHub(context: Context, private val callbacks: Executor) : ListHub {
    private val firestore = FirebaseFirestore.getInstance(FamilyFirebase.app(context))

    override fun attach(familyId: String, onEvent: (ListEvent) -> Unit): ListHub.Attachment {
        val family = firestore.collection("families").document(familyId)
        val items = family.collection("listItems").addSnapshotListener(callbacks, MetadataChanges.INCLUDE) { snap, error ->
            when {
                error != null -> onEvent(ListEvent.Failed(listenError(error)))
                snap != null -> onEvent(
                    itemsOf(snap.documents)?.let { ListEvent.Items(it, snap.metadata.isFromCache) } ?: ListEvent.Failed(ListenError.OTHER),
                )
            }
        }
        val meta = family.collection("listMeta").document("current").addSnapshotListener(callbacks, MetadataChanges.INCLUDE) { snap, error ->
            when {
                error != null -> onEvent(ListEvent.Failed(listenError(error)))
                snap != null -> onEvent(
                    ListEvent.Meta(if (snap.exists()) snap.getLong("familyEpoch") else null, snap.metadata.isFromCache),
                )
            }
        }
        return ListHub.Attachment {
            items.remove()
            meta.remove()
        }
    }

    override fun setNetworkEnabled(enabled: Boolean) {
        if (enabled) firestore.enableNetwork() else firestore.disableNetwork()
    }

    private fun listenError(e: FirebaseFirestoreException): ListenError = when (e.code) {
        FirebaseFirestoreException.Code.PERMISSION_DENIED -> ListenError.PERMISSION_DENIED
        FirebaseFirestoreException.Code.UNAUTHENTICATED -> ListenError.UNAUTHENTICATED
        FirebaseFirestoreException.Code.UNAVAILABLE -> ListenError.UNAVAILABLE
        else -> ListenError.OTHER
    }

    /** Fail closed: one malformed read-model document makes the whole event unusable. */
    private fun itemsOf(docs: List<DocumentSnapshot>): List<ServerItem>? = docs.map { d ->
        val id = ItemId.parse(d.id) ?: return null
        val name = d.getString("name") ?: return null
        val category = d.getString("category")?.let { c -> Category.entries.firstOrNull { it.name == c } } ?: return null
        val checked = d.getBoolean("checked") ?: return null
        val rev = d.getLong("rev") ?: return null
        ServerItem(id, name, category, rev, checked = checked)
    }
}

/** RFC 3339 instant (as the backend formats it) to epoch millis; null when unparseable (fail closed: no trial end known). */
internal fun instantMillis(text: String): Long? = try {
    java.time.Instant.parse(text).toEpochMilli()
} catch (_: java.time.format.DateTimeParseException) {
    null
}

/** BC-ELIG-01: `account.getSession` data → families and account status (pure; JVM-tested). */
internal fun parseSession(data: Map<*, *>): SessionInfo {
    val families = (data["joinedFamilies"] as? List<*>).orEmpty().mapNotNull { f ->
        val m = f as? Map<*, *> ?: return@mapNotNull null
        val id = m["familyId"] as? String ?: return@mapNotNull null
        SessionFamily(
            familyId = id,
            role = m["role"] as? String ?: "",
            accessMode = m["accessMode"] as? String ?: "NONE",
            displayName = m["displayName"] as? String,
            trialEndsAtMillis = (m["trialEndsAt"] as? String)?.let(::instantMillis),
        )
    }
    val elig = data["eligibility"] as? Map<*, *>
    val ended = data["endedMembership"] as? Boolean
    val status = if (elig == null || ended == null) {
        null
    } else {
        AccountStatus(trialEligible = elig["trial"] == "ELIGIBLE", reason = elig["reason"] as? String ?: "NONE", endedMembership = ended)
    }
    return SessionInfo(families, status, child = ChildAccounts.parseChild(data))
}
