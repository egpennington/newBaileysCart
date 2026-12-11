package com.penningtonlabs.baileyscart.family

import android.content.Context
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.penningtonlabs.baileyscart.core.model.offline.ProjectedItem
import com.penningtonlabs.baileyscart.core.model.offline.SyncMark
import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/*
 * The family app's screens (BC-FAMILY-SYNC-01 Step 2; BC-PLAY-READY-01 R1a: main source set;
 * R1b: the customer experience). Test tags are exposed as resource IDs so the two-emulator harness
 * can drive and read the real UI with `uiautomator dump` (no test dependency added).
 */

private const val DAY_MS = 86_400_000L

@Composable
fun FamilyHost(vm: FamilyViewModel) {
    Surface(
        Modifier
            .fillMaxSize()
            .semantics { testTagsAsResourceId = true },
    ) {
        // BC-ELIG-01: the screen scrolls, so every action (Delete account included, F-1) stays reachable on
        // short screens and above the keyboard now that Settings also offers "Start your own family".
        Column(
            Modifier
                .safeDrawingPadding()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (vm.banner.isNotEmpty()) Text(vm.banner, style = MaterialTheme.typography.labelLarge, modifier = Modifier.testTag("banner"))
            when (val ui = vm.ui) {
                FamilyUi.Starting -> Text("Starting…")
                is FamilyUi.SignedOut -> AuthScreen(ui, vm)
                is FamilyUi.NeedsName -> NameScreen(ui, vm)
                is FamilyUi.Unverified -> UnverifiedScreen(ui, vm)
                is FamilyUi.NoFamily -> NoFamilyScreen(ui, vm)
                is FamilyUi.InFamily -> InFamilyScreen(ui, vm)
                is FamilyUi.Revoked -> RevokedScreen(ui, vm)
            }
        }
        vm.signOutPrompt?.let { SignOutDialog(it, vm) }
        vm.leavePrompt?.let { LeaveDialog(it, vm) }
        vm.deletePrompt?.let { DeleteAccountDialog(it, vm) }
        if (vm.join !is JoinState.Idle) JoinDialog(vm.join, vm)
    }
}

/** R1b (PL decision B2): a build with no configured service shows this and creates nothing. */
@Composable
fun ServiceUnavailableScreen() {
    Surface(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }) {
        Column(Modifier.safeDrawingPadding().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Bailey's Cart", style = MaterialTheme.typography.headlineSmall)
            Text("The service isn't available yet.", style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("service_unavailable"))
            Text("This version of the app can't connect to a family list. Nothing on this phone was sent anywhere.")
        }
    }
}

// ---- account ---------------------------------------------------------------------------------

@Composable
private fun AuthScreen(ui: FamilyUi.SignedOut, vm: FamilyViewModel) {
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    val title = when (ui.mode) {
        AuthMode.SIGN_IN -> "Sign in"
        AuthMode.CREATE_ACCOUNT -> "Create your account"
        AuthMode.RESET_PASSWORD -> "Reset your password"
    }
    Text(title, style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("auth_title"))
    if (ui.mode == AuthMode.CREATE_ACCOUNT) Text("Everyone in the family uses their own account. Don't share passwords.")
    OutlinedTextField(
        value = email,
        onValueChange = { email = it },
        label = { Text("Email") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
        modifier = Modifier.fillMaxWidth().testTag("email"),
    )
    if (ui.mode != AuthMode.RESET_PASSWORD) {
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text("Password") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            modifier = Modifier.fillMaxWidth().testTag("password"),
        )
    }
    when (ui.mode) {
        AuthMode.SIGN_IN -> {
            Button(onClick = { vm.signIn(email, password) }, enabled = !ui.busy, modifier = Modifier.testTag("sign_in")) { Text("Sign in") }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { vm.showAuth(AuthMode.CREATE_ACCOUNT) }, modifier = Modifier.testTag("go_create")) { Text("Create an account") }
                TextButton(onClick = { vm.showAuth(AuthMode.RESET_PASSWORD) }, modifier = Modifier.testTag("go_reset")) { Text("Forgot password?") }
            }
        }
        AuthMode.CREATE_ACCOUNT -> {
            Button(onClick = { vm.signUp(email, password) }, enabled = !ui.busy, modifier = Modifier.testTag("sign_up")) { Text("Create account") }
            TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text("I already have an account") }
        }
        AuthMode.RESET_PASSWORD -> {
            Button(onClick = { vm.sendPasswordReset(email) }, enabled = !ui.busy, modifier = Modifier.testTag("send_reset")) { Text("Send reset link") }
            TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text("Back to sign in") }
        }
    }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
}

@Composable
private fun NameScreen(ui: FamilyUi.NeedsName, vm: FamilyViewModel) {
    var name by remember { mutableStateOf("") }
    Text("What should your family call you?", style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("name_title"))
    Text("Other members see this name. It isn't your email, and you can change it later.")
    NameField(name, "Your name") { name = it }
    Button(onClick = { vm.saveName(name) }, enabled = !ui.busy, modifier = Modifier.testTag("save_name")) { Text("Continue") }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
    DeleteAccountEntry(vm)
}

@Composable
private fun NameField(value: String, label: String, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = { if (it.codePointCount(0, it.length) <= 50) onChange(it) },
        label = { Text(label) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words),
        modifier = Modifier.fillMaxWidth().testTag("name_input"),
    )
}

@Composable
private fun UnverifiedScreen(ui: FamilyUi.Unverified, vm: FamilyViewModel) {
    Text("Verify your email", style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("unverified"))
    Text("We sent a link to ${ui.email}. Open it, then come back and tap \"I've verified\". You need a verified email to create or join a family.")
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = vm::checkVerified, modifier = Modifier.testTag("verified")) { Text("I've verified") }
        OutlinedButton(onClick = vm::resendVerification, modifier = Modifier.testTag("resend")) { Text("Resend") }
    }
    Text("Have an invite? You can look at it now.", style = MaterialTheme.typography.titleSmall)
    JoinEntry(vm, busy = false)
    TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    Message(ui.message)
    DeleteAccountEntry(vm)
}

// ---- no family yet: create or join --------------------------------------------------------------

@Composable
private fun NoFamilyScreen(ui: FamilyUi.NoFamily, vm: FamilyViewModel) {
    var familyName by remember { mutableStateOf("") }
    if (ui.conversion) {
        // BC-ELIG-01 Operation Yukon conversion (LEG-02B copy): only when the server says this account's
        // accepted membership ended (Conversion.showConversion).
        Text(Conversion.TITLE, style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("conversion"))
        Text(Conversion.MESSAGE, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("conversion_message"))
        Text(Conversion.CTA, style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("conversion_cta"))
    } else {
        Text("Welcome", style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("no_family"))
        Text("Start a family list, or join one with an invite.", style = MaterialTheme.typography.bodyLarge)
        Text("Start a family", style = MaterialTheme.typography.titleMedium)
    }
    OutlinedTextField(
        value = familyName,
        onValueChange = { if (it.codePointCount(0, it.length) <= 50) familyName = it },
        label = { Text("Family name, for example The Parks") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words),
        modifier = Modifier.fillMaxWidth().testTag("family_name_input"),
    )
    Button(onClick = { vm.createFamily(familyName) }, enabled = !ui.busy, modifier = Modifier.testTag("create_family")) {
        Text(if (ui.conversion) Conversion.CREATE else "Create family")
    }
    Text(if (ui.conversion) Conversion.JOIN else "Join a family", style = MaterialTheme.typography.titleMedium)
    JoinEntry(vm, busy = ui.busy)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = vm::retryResolve, enabled = !ui.busy, modifier = Modifier.testTag("refresh")) { Text("Refresh") }
        TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
    DeleteAccountEntry(vm)
}

/** AC-5: type a code, or tap Paste (the clipboard is read only on that tap). Either way, a preview comes first. */
@Composable
private fun JoinEntry(vm: FamilyViewModel, busy: Boolean) {
    val context = LocalContext.current
    var code by remember { mutableStateOf("") }
    OutlinedTextField(
        value = code,
        onValueChange = { code = it },
        label = { Text("Invite code") },
        placeholder = { Text("ABCD-EFGH-JKMN-PQRS") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters),
        modifier = Modifier.fillMaxWidth().testTag("invite_input"),
    )
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = { vm.offerCode(code) }, enabled = !busy && code.isNotBlank(), modifier = Modifier.testTag("join")) { Text("Continue") }
        OutlinedButton(onClick = { vm.pasteCode { readClipboardText(context) } }, enabled = !busy, modifier = Modifier.testTag("paste")) { Text("Paste invite code") }
    }
}

/** R1b: the invite preview, verification at join, and join progress (AC-1, AC-4). */
@Composable
private fun JoinDialog(state: JoinState, vm: FamilyViewModel) {
    val title: String
    val body: String
    var confirm: (@Composable () -> Unit)? = null
    when (state) {
        is JoinState.Checking -> {
            title = "Checking the invite…"
            body = "Code ${InviteCodes.format(state.code)}"
        }
        is JoinState.Ready -> {
            title = "Join ${state.preview.familyName ?: "this family"}?"
            body = inviteLine(state.preview)
            confirm = { Button(onClick = vm::confirmJoin, modifier = Modifier.testTag("join_confirm")) { Text("Join") } }
        }
        is JoinState.NeedsVerification -> {
            title = "Verify your email to join"
            body = "Open the verification link we emailed you, then tap \"I've verified\" to join ${state.preview.familyName ?: "the family"}."
            confirm = { Button(onClick = vm::checkVerified, modifier = Modifier.testTag("join_verified")) { Text("I've verified") } }
        }
        is JoinState.Joining -> {
            title = "Joining ${state.preview.familyName ?: "the family"}…"
            body = "One moment."
        }
        is JoinState.Joined -> {
            title = "Joined"
            body = ""
        }
        is JoinState.Problem -> {
            title = "Can't use this invite"
            body = state.message
        }
        JoinState.Idle -> return
    }
    AlertDialog(
        onDismissRequest = vm::cancelJoin,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text(title, modifier = Modifier.testTag("join_title")) },
        text = { Text(body, modifier = Modifier.testTag("join_detail")) },
        confirmButton = { confirm?.invoke() ?: TextButton(onClick = vm::cancelJoin, modifier = Modifier.testTag("join_ok")) { Text("OK") } },
        dismissButton = if (confirm != null) {
            { TextButton(onClick = vm::cancelJoin, modifier = Modifier.testTag("join_cancel")) { Text("Not now") } }
        } else {
            null
        },
    )
}

private fun inviteLine(p: InvitePreview): String {
    val by = p.inviterName?.let { "Invited by $it." } ?: "You were invited."
    val until = p.expiresAtMillis?.let { " This invite works until ${DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it))}." } ?: ""
    return by + until
}

// ---- in a family --------------------------------------------------------------------------------

@Composable
private fun InFamilyScreen(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    BackHandler(enabled = ui.page != FamilyPage.LIST) { vm.showPage(FamilyPage.LIST) }
    TopBar(ui, vm)
    when (ui.page) {
        FamilyPage.LIST -> when (val s = ui.screen) {
            EngineScreen.Opening -> Text("Opening the saved list…")
            is EngineScreen.Locked -> LockedPanel(s.reason, vm)
            is EngineScreen.Revoked -> Text("Checking access…")
            is EngineScreen.Ready -> ListPage(s.view, ui, vm)
        }
        FamilyPage.MEMBERS -> MembersPage(ui, vm)
        FamilyPage.INVITE -> InvitePage(ui, vm)
        FamilyPage.SETTINGS -> SettingsPage(ui, vm)
    }
    Message(ui.message)
}

@Composable
private fun TopBar(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    var picking by remember { mutableStateOf(false) }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(ui.familyName ?: "Your family", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f).testTag("family_name"))
        // AC-6: a picker only for people in more than one family.
        if (ui.families.size > 1) {
            Column {
                TextButton(onClick = { picking = true }, modifier = Modifier.testTag("switch_family")) { Text("Switch") }
                DropdownMenu(expanded = picking, onDismissRequest = { picking = false }) {
                    ui.families.forEach { f ->
                        DropdownMenuItem(
                            text = { Text((f.displayName ?: "Unnamed family") + if (f.role == "OWNER") " (Owner)" else "") },
                            onClick = {
                                picking = false
                                vm.switchFamily(f.familyId)
                            },
                            modifier = Modifier.testTag("family_option:${f.displayName ?: ""}"),
                        )
                    }
                }
            }
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        PageButton("List", "page_list", ui.page == FamilyPage.LIST) { vm.showPage(FamilyPage.LIST) }
        PageButton("Members", "page_members", ui.page == FamilyPage.MEMBERS) { vm.showPage(FamilyPage.MEMBERS) }
        if (ui.isOwner) PageButton("Invite", "invite", ui.page == FamilyPage.INVITE) { vm.showPage(FamilyPage.INVITE) }
        PageButton("Settings", "page_settings", ui.page == FamilyPage.SETTINGS) { vm.showPage(FamilyPage.SETTINGS) }
    }
}

@Composable
private fun PageButton(label: String, tag: String, selected: Boolean, onClick: () -> Unit) {
    if (selected) {
        Button(onClick = onClick, modifier = Modifier.testTag(tag)) { Text(label) }
    } else {
        TextButton(onClick = onClick, modifier = Modifier.testTag(tag)) { Text(label) }
    }
}

@Composable
private fun ListPage(view: FamilyView, ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    var draft by remember { mutableStateOf("") }
    var draftError by remember { mutableStateOf<String?>(null) }
    Text(statusLine(view), modifier = Modifier.testTag("status"))
    TrialBanner(view, ui.isOwner)
    if (view.pending > 0) {
        val waiting = if (view.readOnly) "${view.pending} change(s) can't be sent while the list is read-only" else "${view.pending} change(s) waiting to sync"
        Text(waiting, modifier = Modifier.testTag("pending"))
    }
    view.problems.forEach { Text("Not applied — $it", color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("problem")) }
    view.unreadable?.let { Text("The list can't be shown ($it).", color = MaterialTheme.colorScheme.error) }
    if (!view.readOnly) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = draft,
                onValueChange = {
                    draft = it
                    draftError = null
                },
                label = { Text("Add an item") },
                singleLine = true,
                modifier = Modifier.weight(1f).testTag("item_input"),
            )
            Button(
                onClick = {
                    draftError = vm.add(draft)
                    if (draftError == null) draft = ""
                },
                modifier = Modifier.testTag("add"),
            ) { Text("Add") }
        }
        Message(draftError)
    }
    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 420.dp)) {
        items(view.items, key = { it.itemId.value }) { item -> ItemRow(item, view.readOnly, vm) }
    }
    if (view.items.isEmpty()) Text("No items yet.", modifier = Modifier.testTag("empty"))
}

/** R1b: the owner's trial countdown, and the read-only notice for everyone (AC: preserve the 21-day trial). */
@Composable
private fun TrialBanner(view: FamilyView, isOwner: Boolean) {
    if (view.readOnly) {
        Text(
            "Read-only: this family's trial has ended. You can see the list, but changes are turned off.",
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.testTag("read_only_banner"),
        )
        return
    }
    val until = view.writableUntilMillis ?: return
    if (!isOwner) return
    val days = ((until - System.currentTimeMillis() + DAY_MS - 1) / DAY_MS).coerceAtLeast(0)
    Text(if (days == 1L) "Trial: 1 day left" else "Trial: $days days left", modifier = Modifier.testTag("trial_banner"))
}

@Composable
private fun ItemRow(item: ProjectedItem, readOnly: Boolean, vm: FamilyViewModel) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().testTag("item:${item.name}"),
    ) {
        Checkbox(
            checked = item.checked,
            onCheckedChange = { vm.setChecked(item.itemId, it) },
            enabled = !readOnly,
            modifier = Modifier.testTag("check:${item.name}"),
        )
        Text(
            item.name + if (item.sync == SyncMark.PENDING) "  (waiting)" else "",
            modifier = Modifier.weight(1f).testTag("name:${item.name}"),
        )
        if (!readOnly) TextButton(onClick = { vm.delete(item.itemId) }, modifier = Modifier.testTag("delete:${item.name}")) { Text("Delete") }
    }
}

/** AC-2: names and roles only; never emails or account IDs. R2: the owner can remove a member. */
@Composable
private fun MembersPage(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    Text("Members", style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("members_title"))
    val members = ui.members
    if (members == null) {
        Text("Loading…")
        return
    }
    var confirm by remember { mutableStateOf<Member?>(null) }
    members.forEach { m ->
        val role = if (m.role == "OWNER") "(Owner)" else "(Member)"
        val you = if (m.isSelf) " (you)" else ""
        val name = m.displayName ?: "Family member"
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("$name $role$you", modifier = Modifier.weight(1f).testTag("member:$name"))
            // The server gives a memberRef to the owner only, on MEMBER rows.
            if (ui.isOwner && m.memberRef != null) {
                TextButton(onClick = { confirm = m }, enabled = !ui.busy, modifier = Modifier.testTag("remove:$name")) { Text("Remove") }
            }
        }
    }
    Text("${members.size} of 6 members")
    confirm?.let { m ->
        val name = m.displayName ?: "this member"
        val family = ui.familyName ?: "the family"
        AlertDialog(
            onDismissRequest = { confirm = null },
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            title = { Text("Remove $name?") },
            text = { Text("$name will lose access to $family right away. Things $name added stay on the list.", modifier = Modifier.testTag("remove_detail")) },
            confirmButton = {
                Button(onClick = { confirm = null; vm.removeMember(m) }, modifier = Modifier.testTag("remove_confirm")) { Text("Remove") }
            },
            dismissButton = { TextButton(onClick = { confirm = null }, modifier = Modifier.testTag("remove_cancel")) { Text("Cancel") } },
        )
    }
}

/** Owner only: a fresh single-use code, shared through the share sheet or copied. */
@Composable
private fun InvitePage(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    val context = LocalContext.current
    Text("Invite someone", style = MaterialTheme.typography.titleMedium)
    Text("Each invite works once, for one person, for 48 hours.")
    val invite = ui.invite
    if (invite == null) {
        Text(if (ui.busy) "Creating an invite…" else "No invite yet.")
        if (!ui.busy) Button(onClick = vm::createInvite, modifier = Modifier.testTag("new_invite")) { Text("Create an invite") }
        return
    }
    Text(InviteCodes.format(invite.code), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("invite_code"))
    invite.expiresAtMillis?.let {
        Text("Expires ${DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(it))}", modifier = Modifier.testTag("invite_expiry"))
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = { share(context, vm.shareText(invite)) }, modifier = Modifier.testTag("share_invite")) { Text("Share invite") }
        OutlinedButton(onClick = { copyToClipboard(context, "Invite code", InviteCodes.format(invite.code)) }, modifier = Modifier.testTag("copy_code")) { Text("Copy code") }
    }
    TextButton(onClick = vm::createInvite, modifier = Modifier.testTag("new_invite")) { Text("Create a different invite") }
}

private fun share(context: Context, text: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }
    context.startActivity(Intent.createChooser(send, "Share invite"))
}

@Composable
private fun SettingsPage(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    var name by remember { mutableStateOf(vm.currentName ?: "") }
    Text("Settings", style = MaterialTheme.typography.titleMedium)
    NameField(name, "Your name") { name = it }
    Button(onClick = { vm.saveName(name) }, enabled = !ui.busy, modifier = Modifier.testTag("save_name")) { Text("Save name") }
    Text("Join another family", style = MaterialTheme.typography.titleSmall)
    JoinEntry(vm, busy = ui.busy)
    TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    // BC-ELIG-01 (D-Y1): a member who owns no family can start their own; the server decides the trial.
    if (!ui.isOwner && ui.families.none { it.role == "OWNER" }) StartOwnFamily(ui, vm)
    // R2: members can leave; the owner ends the family only by deleting their account.
    if (!ui.isOwner) {
        TextButton(onClick = vm::requestLeave, modifier = Modifier.testTag("leave_family")) { Text("Leave ${ui.familyName ?: "this family"}") }
    }
    DeleteAccountEntry(vm)
}

@Composable
private fun StartOwnFamily(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    var ownName by remember { mutableStateOf("") }
    Text("Start your own family", style = MaterialTheme.typography.titleSmall)
    OutlinedTextField(
        value = ownName,
        onValueChange = { if (it.codePointCount(0, it.length) <= 50) ownName = it },
        label = { Text("Family name") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words),
        modifier = Modifier.fillMaxWidth().testTag("own_family_name"),
    )
    Button(onClick = { vm.startOwnFamily(ownName) }, enabled = !ui.busy, modifier = Modifier.testTag("start_own_family")) {
        Text("Start your own family")
    }
}

/**
 * F-1 (PL rule 6): personal account deletion for every signed-in user. Shown in Settings (in a family)
 * and on the name, verification and no-family screens. The dialog explains from a fresh session.
 */
@Composable
private fun DeleteAccountEntry(vm: FamilyViewModel) {
    TextButton(onClick = vm::requestDeleteAccount, modifier = Modifier.testTag("delete_account")) { Text("Delete account") }
}

/** R2: leaving always asks first, and says what it discards. */
@Composable
private fun LeaveDialog(prompt: LeavePrompt, vm: FamilyViewModel) {
    val family = prompt.familyName ?: "this family"
    val unsent = when (val n = prompt.unsent) {
        null -> "Changes on this phone that haven't been sent yet will be lost."
        0 -> ""
        else -> "$n change(s) on this phone haven't been sent yet and will be lost."
    }
    AlertDialog(
        onDismissRequest = vm::cancelLeave,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text("Leave $family?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(listOf("You'll lose access to $family and its list.", unsent, "The copy on this phone will be removed. You can join again only with a new invite.").filter { it.isNotEmpty() }.joinToString(" "), modifier = Modifier.testTag("leave_detail"))
                Message(prompt.message)
            }
        },
        confirmButton = { Button(onClick = vm::confirmLeave, enabled = !prompt.busy, modifier = Modifier.testTag("leave_confirm")) { Text(if (prompt.busy) "Leaving…" else "Leave") } },
        dismissButton = { TextButton(onClick = vm::cancelLeave, enabled = !prompt.busy, modifier = Modifier.testTag("leave_cancel")) { Text("Cancel") } },
    )
}

/** R2: deleting the account explains the consequences and needs the password again (recent sign-in). */
@Composable
private fun DeleteAccountDialog(prompt: DeletePrompt, vm: FamilyViewModel) {
    var password by remember { mutableStateOf("") }
    // F-1: the explanation comes from a fresh session (DeleteConsequences); null while checking.
    val consequence = DeleteConsequences.text(prompt.consequence)
    val ready = DeleteConsequences.canConfirm(prompt.consequence)
    AlertDialog(
        onDismissRequest = vm::cancelDeleteAccount,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text("Delete your account?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (consequence == null) {
                    Text("Checking your families…", modifier = Modifier.testTag("delete_checking"))
                } else {
                    Text(consequence, modifier = Modifier.testTag("delete_detail"))
                }
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Password") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    modifier = Modifier.fillMaxWidth().testTag("delete_password"),
                )
                Message(prompt.message)
            }
        },
        confirmButton = {
            Button(onClick = { vm.confirmDeleteAccount(password) }, enabled = ready && !prompt.busy, modifier = Modifier.testTag("delete_confirm")) {
                Text(if (prompt.busy) "Deleting…" else "Delete account")
            }
        },
        dismissButton = { TextButton(onClick = vm::cancelDeleteAccount, enabled = !prompt.busy, modifier = Modifier.testTag("delete_cancel")) { Text("Cancel") } },
    )
}

@Composable
private fun RevokedScreen(ui: FamilyUi.Revoked, vm: FamilyViewModel) {
    Text(revokedTitle(ui.reason, ui.familyName), style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("revoked"))
    val unsent = if (ui.unsent > 0) "${ui.unsent} change(s) on this phone weren't sent. " else ""
    val copy = when (ui.outcome) {
        PurgeOutcome.DONE -> "This phone's copy was removed."
        PurgeOutcome.KEY_DELETED_FILES_REMAIN -> "This phone's copy can no longer be read; some files will be removed later."
        PurgeOutcome.FAILED -> "This phone's copy couldn't be removed. Signing out removes it."
    }
    Text(unsent + copy, modifier = Modifier.testTag("revoked_detail"))
    Button(onClick = vm::acknowledgeRevoked, modifier = Modifier.testTag("revoked_ok")) { Text("OK") }
}

/** D11-3: sign-out always asks first, and says what it discards. */
@Composable
private fun SignOutDialog(prompt: SignOutPrompt, vm: FamilyViewModel) {
    val unsent = when (val n = prompt.unsent) {
        null -> "Changes on this phone that haven't been sent yet will be lost."
        0 -> "All your changes have been sent."
        else -> "$n change(s) on this phone haven't been sent yet and will be lost."
    }
    AlertDialog(
        onDismissRequest = vm::cancelSignOut,
        // A dialog is its own window: expose its test tags as resource IDs for the D3 harness too.
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = { Text("Sign out?") },
        text = { Text("$unsent The family list saved on this phone will be removed. It downloads again when you sign back in.", modifier = Modifier.testTag("sign_out_detail")) },
        confirmButton = { Button(onClick = vm::confirmSignOut, modifier = Modifier.testTag("sign_out_confirm")) { Text("Sign out") } },
        dismissButton = { TextButton(onClick = vm::cancelSignOut, modifier = Modifier.testTag("sign_out_cancel")) { Text("Cancel") } },
    )
}

/** D11-4: "Reset this device's copy" for a locked store, after a clear explanation and confirmation. */
@Composable
private fun LockedPanel(reason: String, vm: FamilyViewModel) {
    var confirming by remember { mutableStateOf(false) }
    Text("The list saved on this phone can't be opened.", style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("locked"))
    Text("Reason: $reason", modifier = Modifier.testTag("locked_reason"))
    if (reason == VerifiedStoreGate.EMAIL_NOT_VERIFIED) {
        Text("Verify your email address, then try again.")
    } else {
        Text(
            "Try again first. If it still can't be opened, you can reset this phone's copy: it is deleted from this " +
                "phone and the family list downloads again. Your family's list on the server is not affected.",
        )
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = vm::retryOpen, modifier = Modifier.testTag("locked_retry")) { Text("Try again") }
        if (reason != VerifiedStoreGate.EMAIL_NOT_VERIFIED) {
            OutlinedButton(onClick = { confirming = true }, modifier = Modifier.testTag("reset_local")) { Text("Reset this device's copy") }
        }
        TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            title = { Text("Reset this device's copy?") },
            text = {
                Text(
                    "The saved copy on this phone is deleted and can't be recovered. Changes made on this phone that " +
                        "were never sent are lost. The family list then downloads again from the server.",
                    modifier = Modifier.testTag("reset_detail"),
                )
            },
            confirmButton = {
                Button(onClick = {
                    confirming = false
                    vm.resetLocalCopy()
                }, modifier = Modifier.testTag("reset_confirm")) { Text("Reset") }
            },
            dismissButton = { TextButton(onClick = { confirming = false }, modifier = Modifier.testTag("reset_cancel")) { Text("Cancel") } },
        )
    }
}

@Composable
private fun Message(text: String?) {
    if (text != null) Text(text, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("message"))
}

private fun statusLine(view: FamilyView): String {
    val synced = view.lastSyncedAtMillis?.let { SimpleDateFormat("HH:mm:ss", Locale.US).format(Date(it)) }
    return when (view.connection) {
        Connection.CONNECTING -> "Connecting…"
        Connection.ONLINE -> "Online" + (synced?.let { " · synced $it" } ?: "")
        Connection.OFFLINE -> "Offline" + (synced?.let { ", last synced at $it" } ?: ", showing the saved list")
        Connection.CHECKING_ACCESS -> "Access is being checked"
        Connection.SIGN_IN_REFRESH -> "Refreshing sign-in…"
        Connection.ERROR -> "Can't sync right now; will retry when the app is reopened"
    }
}

/** R2: the message when a family is no longer available on this phone (AC-11). */
internal fun revokedTitle(reason: RevokeReason, familyName: String?): String {
    val family = familyName ?: "this family"
    return when (reason) {
        RevokeReason.FAMILY_CLOSED -> "${familyName ?: "This family"} was closed by its owner."
        RevokeReason.LEFT -> "You left $family."
        RevokeReason.NO_LONGER_MEMBER -> "You're no longer a member of $family."
    }
}
