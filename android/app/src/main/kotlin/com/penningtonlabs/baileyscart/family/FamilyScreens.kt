package com.penningtonlabs.baileyscart.family

import android.content.Context
import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import com.penningtonlabs.baileyscart.R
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
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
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

@Composable
fun FamilyHost(vm: FamilyViewModel) {
    Surface(
        Modifier
            .fillMaxSize()
            .semantics { testTagsAsResourceId = true },
    ) {
        // BC-UX-01: the family list has its own layout (header, fixed entry panel, scrolling list,
        // bottom navigation), so it is not inside the scrolling column used by the other screens.
        val inFamily = vm.ui as? FamilyUi.InFamily
        if (inFamily != null) {
            Column(Modifier.fillMaxSize()) {
                if (vm.banner.isNotEmpty()) Text(vm.banner, style = MaterialTheme.typography.labelLarge, modifier = Modifier.safeDrawingPadding().testTag("banner"))
                InFamilyScreen(inFamily, vm)
            }
        } else {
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
                    is FamilyUi.InFamily -> Unit // drawn above
                    is FamilyUi.Revoked -> RevokedScreen(ui, vm)
                }
            }
        }
        vm.signOutPrompt?.let { SignOutDialog(it, vm) }
        vm.leavePrompt?.let { LeaveDialog(it, vm) }
        vm.deletePrompt?.let { DeleteAccountDialog(it, vm) }
        vm.childPrompt?.let { ChildActionDialog(it, vm) }
        if (vm.join !is JoinState.Idle) JoinDialog(vm.join, vm)
        // WP-B: the appreciative message, once, and only after the server confirmed read-only (never the device clock).
        val view = (inFamily?.screen as? EngineScreen.Ready)?.view
        if (WonInJaeCopy.showMessage(view, vm.trialAcknowledged)) TrialEndedDialog(vm)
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
    if (ui.mode == AuthMode.JOIN_YOUR_FAMILY) return JoinYourFamilyScreen(ui, vm)
    if (ui.mode == AuthMode.SETUP_CHILD) return ChildSetupScreen(ui, vm)
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var day by remember { mutableStateOf("") }
    var month by remember { mutableStateOf("") }
    var year by remember { mutableStateOf("") }
    val title = when (ui.mode) {
        AuthMode.SIGN_IN -> "Sign in"
        AuthMode.CREATE_ACCOUNT -> "Create your account"
        else -> "Reset your password"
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
    if (ui.mode == AuthMode.CREATE_ACCOUNT) {
        // WP-A Slice 2: the neutral date-of-birth screen (no hint of any threshold; the server decides).
        Text(ChildCopy.DOB_LABEL, style = MaterialTheme.typography.titleSmall)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DobField(day, ChildCopy.DAY, "dob_day", 2, Modifier.weight(1f)) { day = it }
            DobField(month, ChildCopy.MONTH, "dob_month", 2, Modifier.weight(1f)) { month = it }
            DobField(year, ChildCopy.YEAR, "dob_year", 4, Modifier.weight(1.4f)) { year = it }
        }
    }
    when (ui.mode) {
        AuthMode.SIGN_IN -> {
            Button(onClick = { vm.signIn(email, password) }, enabled = !ui.busy, modifier = Modifier.testTag("sign_in")) { Text("Sign in") }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(onClick = { vm.showAuth(AuthMode.CREATE_ACCOUNT) }, modifier = Modifier.testTag("go_create")) { Text("Create an account") }
                TextButton(onClick = { vm.showAuth(AuthMode.RESET_PASSWORD) }, modifier = Modifier.testTag("go_reset")) { Text("Forgot password?") }
            }
            TextButton(onClick = vm::showChildSetup, modifier = Modifier.testTag("go_child_setup")) { Text(ChildCopy.SETUP_ENTRY) }
        }
        AuthMode.CREATE_ACCOUNT -> {
            Button(onClick = { vm.signUp(email, password, day, month, year) }, enabled = !ui.busy, modifier = Modifier.testTag("sign_up")) { Text("Create account") }
            TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text("I already have an account") }
        }
        else -> {
            Button(onClick = { vm.sendPasswordReset(email) }, enabled = !ui.busy, modifier = Modifier.testTag("send_reset")) { Text("Send reset link") }
            TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text("Back to sign in") }
        }
    }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
    LegalLinksSection()
}

@Composable
private fun DobField(value: String, label: String, tag: String, max: Int, modifier: Modifier, onChange: (String) -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = { v -> if (v.length <= max && v.all(Char::isDigit)) onChange(v) },
        label = { Text(label) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        modifier = modifier.testTag(tag),
    )
}

/** RD-7: the under-18 outcome of the age screen. Shown instead of the create form on this phone from then on. */
@Composable
private fun JoinYourFamilyScreen(ui: FamilyUi.SignedOut, vm: FamilyViewModel) {
    Text(ChildCopy.JOIN_TITLE, style = MaterialTheme.typography.headlineSmall, modifier = Modifier.semantics { heading() }.testTag("join_your_family"))
    Text(ChildCopy.JOIN_BODY, style = MaterialTheme.typography.bodyLarge)
    Button(onClick = vm::showChildSetup, modifier = Modifier.testTag("have_setup_code")) { Text(ChildCopy.JOIN_HAVE_CODE) }
    TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text(ChildCopy.BACK_TO_SIGN_IN) }
    Message(ui.message)
    LegalLinksSection()
}

/** WP-A Slice 2: child setup with the parent's code (children.redeem). */
@Composable
private fun ChildSetupScreen(ui: FamilyUi.SignedOut, vm: FamilyViewModel) {
    var code by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    Text(ChildCopy.SETUP_TITLE, style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("child_setup_title"))
    Text(ChildCopy.SETUP_BODY)
    OutlinedTextField(
        value = code,
        onValueChange = { code = it },
        label = { Text(ChildCopy.SETUP_CODE) },
        placeholder = { Text("ABCD-EFGH-JKMN-PQRS") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters),
        modifier = Modifier.fillMaxWidth().testTag("setup_code"),
    )
    OutlinedTextField(
        value = email,
        onValueChange = { email = it },
        label = { Text("Email") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
        modifier = Modifier.fillMaxWidth().testTag("email"),
    )
    OutlinedTextField(
        value = password,
        onValueChange = { password = it },
        label = { Text("Password") },
        singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        modifier = Modifier.fillMaxWidth().testTag("password"),
    )
    Button(onClick = { vm.setupChild(code, email, password) }, enabled = !ui.busy, modifier = Modifier.testTag("setup_child")) { Text(ChildCopy.SETUP_BUTTON) }
    TextButton(onClick = { vm.showAuth(AuthMode.SIGN_IN) }, modifier = Modifier.testTag("go_sign_in")) { Text(ChildCopy.BACK_TO_SIGN_IN) }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
    LegalLinksSection()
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
    LegalLinksSection()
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
    if (ui.child) {
        Text(ChildCopy.CHILD_VERIFY_TITLE, style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("unverified"))
        Text(ChildCopy.childVerifyBody(ui.email))
    } else {
        Text("Verify your email", style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("unverified"))
        Text("We sent a link to ${ui.email}. Open it, then come back and tap \"I've verified\". You need a verified email to create or join a family.")
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(onClick = vm::checkVerified, modifier = Modifier.testTag("verified")) { Text("I've verified") }
        OutlinedButton(onClick = vm::resendVerification, modifier = Modifier.testTag("resend")) { Text("Resend") }
    }
    if (!ui.child) {
        Text("Have an invite? You can look at it now.", style = MaterialTheme.typography.titleSmall)
        JoinEntry(vm, busy = false)
    }
    TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    Message(ui.message)
    DeleteAccountEntry(vm)
    LegalLinksSection()
}

// ---- no family yet: create or join --------------------------------------------------------------

@Composable
private fun NoFamilyScreen(ui: FamilyUi.NoFamily, vm: FamilyViewModel) {
    if (ui.child) return ChildNoFamilyScreen(ui, vm)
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
    LegalLinksSection()
}

/** WP-A Slice 2: a child account never creates or joins a family itself (the server refuses it too). */
@Composable
private fun ChildNoFamilyScreen(ui: FamilyUi.NoFamily, vm: FamilyViewModel) {
    Text(ChildCopy.CHILD_NO_FAMILY_TITLE, style = MaterialTheme.typography.titleLarge, modifier = Modifier.testTag("child_no_family"))
    Text(ChildCopy.CHILD_NO_FAMILY_BODY, style = MaterialTheme.typography.bodyLarge)
    // WP-A Slice 4: rejoin with a new code from the guardian, on this same account.
    var code by remember { mutableStateOf("") }
    Text(ChildCopy.REJOIN_ENTRY, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
    Text(ChildCopy.REJOIN_BODY)
    OutlinedTextField(
        value = code,
        onValueChange = { code = it },
        label = { Text(ChildCopy.SETUP_CODE) },
        singleLine = true,
        enabled = !ui.busy,
        modifier = Modifier.fillMaxWidth().testTag("rejoin_code"),
    )
    Button(onClick = { vm.rejoinFamily(code) }, enabled = !ui.busy && code.isNotBlank(), modifier = Modifier.testTag("rejoin_submit")) { Text(ChildCopy.REJOIN_BUTTON) }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = vm::retryResolve, enabled = !ui.busy, modifier = Modifier.testTag("refresh")) { Text("Refresh") }
        TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
    }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
    Message(ui.message)
    DeleteAccountEntry(vm)
    LegalLinksSection()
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
            title = state.title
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
    // BC-UX-01: a compact branded header, the page, and Shopping / Family / Settings at the bottom.
    Scaffold(
        topBar = { BrandHeader(ui, vm) },
        bottomBar = { BottomNav(ui, vm) },
        containerColor = MaterialTheme.colorScheme.background,
    ) { padding ->
        val content = Modifier
            .padding(padding)
            .consumeWindowInsets(padding)
            .imePadding()
            .fillMaxSize()
        when (ui.page) {
            FamilyPage.LIST -> Column(content) {
                when (val s = ui.screen) {
                    EngineScreen.Opening -> PagePadding { Text("Opening the saved list…") }
                    is EngineScreen.Locked -> PagePadding { LockedPanel(s.reason, vm) }
                    is EngineScreen.Revoked -> PagePadding { Text("Checking access…") }
                    is EngineScreen.Ready -> ShoppingPage(s.view, ui, vm)
                }
                if (ui.message != null) PagePadding { Message(ui.message) }
            }
            else -> Column(
                content.verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when (ui.page) {
                    FamilyPage.MEMBERS -> FamilyPageContent(ui, vm)
                    FamilyPage.INVITE -> InvitePage(ui, vm)
                    FamilyPage.INVITE_CHILD -> InviteChildPage(ui, vm)
                    else -> SettingsPage(ui, vm)
                }
                Message(ui.message)
            }
        }
    }
}

@Composable
private fun PagePadding(content: @Composable () -> Unit) {
    Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) { content() }
}

/** Bailey the bulldog (the approved R4b artwork, unmodified), the app name, the family and the sync state. */
@Composable
private fun BrandHeader(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    var picking by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier
            .fillMaxWidth()
            .background(BaileysColors.Forest)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
            .heightIn(min = 56.dp)
            .padding(start = 16.dp, end = 12.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.size(40.dp).clip(CircleShape).background(Color.White),
        ) {
            // The launcher foreground keeps the artwork inside its safe zone; drawn larger and clipped
            // to the circle so Bailey is legible at header size. Aspect ratio is kept (Fit).
            Image(
                painter = painterResource(R.mipmap.ic_launcher_foreground),
                contentDescription = "Bailey the bulldog",
                contentScale = ContentScale.Fit,
                modifier = Modifier.requiredSize(64.dp).testTag("brand_logo"),
            )
        }
        Column(Modifier.weight(1f)) {
            Text("Bailey's Cart", color = Color.White, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            val family = ui.familyName ?: "Your family"
            if (ui.families.size > 1) {
                // AC-6: a picker only for people in more than one family.
                Box {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .heightIn(min = 32.dp)
                            .clickable(role = Role.Button, onClickLabel = "Switch family") { picking = true }
                            .testTag("switch_family"),
                    ) {
                        Text(family, color = BaileysColors.ForestTint, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("family_name"))
                        Icon(painterResource(R.drawable.ic_chevron_down), contentDescription = null, tint = BaileysColors.ForestTint, modifier = Modifier.size(18.dp))
                    }
                    DropdownMenu(expanded = picking, onDismissRequest = { picking = false }, modifier = Modifier.semantics { testTagsAsResourceId = true }) {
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
            } else {
                Text(family, color = BaileysColors.ForestTint, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("family_name"))
            }
        }
        (ui.screen as? EngineScreen.Ready)?.let { SyncChip(it.view) }
    }
}

/** Compact sync state; the full sentence is the chip's spoken description. */
@Composable
private fun SyncChip(view: FamilyView) {
    val short = when {
        view.confirmedReadOnly -> "View only" // WP-B: calm wording; the server confirmed
        view.editingPaused -> "Paused" // WP-B: the owner's estimate only, not a confirmation
        view.connection == Connection.ONLINE && view.pending > 0 -> "${view.pending} waiting"
        view.connection == Connection.ONLINE -> "Synced"
        view.connection == Connection.OFFLINE -> "Offline"
        view.connection == Connection.ERROR -> "Not syncing"
        else -> "Connecting"
    }
    val full = statusLine(view)
    Text(
        short,
        color = Color.White,
        style = MaterialTheme.typography.labelMedium,
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(Color(0xFF2B6E40))
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .semantics { contentDescription = full }
            .testTag("sync_chip"),
    )
}

@Composable
private fun BottomNav(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    NavigationBar(containerColor = Color.White) {
        NavItem("Shopping", R.drawable.ic_nav_shopping, "page_list", ui.page == FamilyPage.LIST) { vm.showPage(FamilyPage.LIST) }
        NavItem("Family", R.drawable.ic_nav_family, "page_members", ui.page == FamilyPage.MEMBERS || ui.page == FamilyPage.INVITE || ui.page == FamilyPage.INVITE_CHILD) {
            vm.showPage(FamilyPage.MEMBERS)
        }
        NavItem("Settings", R.drawable.ic_nav_settings, "page_settings", ui.page == FamilyPage.SETTINGS) { vm.showPage(FamilyPage.SETTINGS) }
    }
}

@Composable
private fun RowScope.NavItem(label: String, icon: Int, tag: String, selected: Boolean, onClick: () -> Unit) {
    NavigationBarItem(
        selected = selected,
        onClick = onClick,
        icon = { Icon(painterResource(icon), contentDescription = null) },
        label = { Text(label) },
        modifier = Modifier.testTag(tag),
    )
}

/** The Family tab: members, and the owner's way to invite someone. */
@Composable
private fun FamilyPageContent(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    MembersPage(ui, vm)
    if (ui.isOwner) {
        Button(onClick = { vm.showPage(FamilyPage.INVITE) }, modifier = Modifier.testTag("invite")) { Text("Invite someone") }
        OutlinedButton(onClick = vm::showInviteChild, modifier = Modifier.testTag("invite_child")) { Text(ChildCopy.INVITE_CHILD) }
        ChildrenSection(ui, vm)
    }
}

/** WP-A Slice 2, owner: the guardian's children, their status and the management actions. */
@Composable
private fun ChildrenSection(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    val children = ui.children ?: return
    if (children.isEmpty()) return
    Text(ChildCopy.YOUR_CHILDREN, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() }.testTag("your_children"))
    children.forEach { c ->
        val name = c.name ?: "Child"
        Column(Modifier.fillMaxWidth().testTag("child:$name")) {
            Text("$name (${ChildCopy.ageLabel(c.ageGroup)})", style = MaterialTheme.typography.bodyLarge)
            Text(ChildCopy.status(c), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("child_status:$name"))
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (c.canIssueCode) TextButton(onClick = { vm.issueChildCode(c) }, enabled = !ui.busy, modifier = Modifier.testTag("child_code:$name")) { Text(ChildCopy.NEW_CODE) }
                if (c.canRemove) TextButton(onClick = { vm.requestChildAction(c, delete = false) }, enabled = !ui.busy, modifier = Modifier.testTag("child_remove:$name")) { Text(ChildCopy.REMOVE_ACCESS) }
                if (c.canDelete) TextButton(onClick = { vm.requestChildAction(c, delete = true) }, enabled = !ui.busy, modifier = Modifier.testTag("child_delete:$name")) { Text(ChildCopy.DELETE_CHILD) }
                if (c.reinvitable) TextButton(onClick = { vm.requestChildReinvite(c) }, enabled = !ui.busy, modifier = Modifier.testTag("child_reinvite:$name")) { Text(ChildCopy.INVITE_AGAIN) }
            }
        }
    }
}

/** WP-A Slice 2: Invite your child (the five approved inputs), then the code to give the child. */
@Composable
private fun InviteChildPage(ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    val context = LocalContext.current
    val uri = LocalUriHandler.current
    Text(ChildCopy.INVITE_CHILD, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() }.testTag("invite_child_title"))
    val issued = ui.childCode
    if (issued != null) {
        val (name, result) = issued
        val code = result.code
        if (result.consentState != "GRANTED") {
            Text(ChildCopy.pendingBody(name), modifier = Modifier.testTag("child_pending"))
        } else if (code != null) {
            Text(ChildCopy.codeTitle(name), style = MaterialTheme.typography.titleSmall)
            Text(InviteCodes.format(code), style = MaterialTheme.typography.headlineSmall, modifier = Modifier.testTag("child_setup_code"))
            Text(if (result.rejoin) ChildCopy.REJOIN_CODE_HELP else ChildCopy.CODE_HELP)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { share(context, vm.childShareText(name, code, result.rejoin)) }, modifier = Modifier.testTag("share_child_code")) { Text("Share code") }
                OutlinedButton(onClick = { copyToClipboard(context, ChildCopy.SETUP_CODE, InviteCodes.format(code)) }, modifier = Modifier.testTag("copy_child_code")) { Text("Copy code") }
            }
        }
        TextButton(onClick = { vm.showPage(FamilyPage.MEMBERS) }, modifier = Modifier.testTag("child_done")) { Text("Done") }
        return
    }
    var name by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var age by remember { mutableStateOf<String?>(null) }
    var declared by remember { mutableStateOf(false) }
    NameField(name, ChildCopy.CHILD_NAME) { name = it }
    OutlinedTextField(
        value = email,
        onValueChange = { email = it },
        label = { Text(ChildCopy.CHILD_EMAIL) },
        supportingText = { Text(ChildCopy.CHILD_EMAIL_HINT) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
        modifier = Modifier.fillMaxWidth().testTag("child_email"),
    )
    Text(ChildCopy.AGE, style = MaterialTheme.typography.titleSmall)
    Row(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        for ((value, label) in listOf("CHILD_11_12" to ChildCopy.AGE_11_12, "TEEN_13_17" to ChildCopy.AGE_13_17)) {
            Row(
                Modifier.selectable(selected = age == value, onClick = { age = value }, role = Role.RadioButton).testTag("age:$value"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = age == value, onClick = null)
                Text(label)
            }
        }
    }
    Text(ChildCopy.EXPLANATION, style = MaterialTheme.typography.bodyMedium)
    TextButton(onClick = { runCatching { uri.openUri(ChildCopy.CHILD_NOTICE_URL) } }, modifier = Modifier.testTag("child_privacy")) { Text(ChildCopy.CHILD_NOTICE_LABEL) }
    Row(
        Modifier.toggleable(value = declared, onValueChange = { declared = it }, role = Role.Checkbox).testTag("guardian_declaration"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(checked = declared, onCheckedChange = null)
        Text(ChildCopy.declaration(name.trim()))
    }
    Button(onClick = { vm.inviteChild(name, email, age, declared) }, enabled = !ui.busy, modifier = Modifier.testTag("send_child_invite")) {
        Text(ChildCopy.inviteButton(name.trim()))
    }
    if (ui.busy) Text("Working…", modifier = Modifier.testTag("busy"))
}

// ---- shopping (BC-UX-01) ---------------------------------------------------------------------

@Composable
private fun ShoppingPage(view: FamilyView, ui: FamilyUi.InFamily, vm: FamilyViewModel) {
    val layout = ShoppingList.layout(view.items)
    var purchasedOpen by remember { mutableStateOf(false) }
    var confirmClear by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<ProjectedItem?>(null) }
    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .fillMaxWidth()
                .background(Color.White)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TrialBanner(view, ui.isOwner)
            if (view.confirmedReadOnly) {
                // WP-B (CM-DES-01): unsent changes are listed apart, never drawn over the family's groceries.
                if (view.notApplied.isNotEmpty()) {
                    Text(
                        WonInJaeCopy.NOT_SAVED + ": " + view.notApplied.joinToString(", "),
                        style = MaterialTheme.typography.bodySmall,
                        color = BaileysColors.InkMuted,
                        modifier = Modifier.testTag("not_applied"),
                    )
                }
                if (view.unconfirmed > 0) {
                    Text(WonInJaeCopy.checking(view.unconfirmed), style = MaterialTheme.typography.bodySmall, color = BaileysColors.InkMuted, modifier = Modifier.testTag("unconfirmed"))
                }
            } else if (view.pending > 0) {
                Text("${view.pending} change(s) waiting to sync", style = MaterialTheme.typography.bodySmall, color = BaileysColors.InkMuted, modifier = Modifier.testTag("pending"))
            }
            view.problems.forEach { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("problem")) }
            if (view.kept.isNotEmpty()) {
                Text(
                    KEPT_MESSAGE + " (" + view.kept.joinToString(", ") + ")",
                    color = BaileysColors.ForestDark,
                    modifier = Modifier.testTag("kept"),
                )
            }
            if (view.expired) {
                Text(EXPIRED_MESSAGE, color = BaileysColors.ForestDark, modifier = Modifier.testTag("expired_notice"))
            }
            view.unreadable?.let { Text("The list can't be shown ($it).", color = MaterialTheme.colorScheme.error) }
            if (!view.readOnly) EntryPanel(vm)
        }
        HorizontalDivider(color = BaileysColors.Line)
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth().testTag("shopping_list"),
            contentPadding = PaddingValues(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 16.dp),
        ) {
            layout.departments.forEach { section ->
                item(key = "dept-${section.category.name}") { DepartmentHeader(section) }
                item(key = "card-${section.category.name}") {
                    ItemCard {
                        section.items.forEachIndexed { i, item ->
                            if (i > 0) HorizontalDivider(color = BaileysColors.Line)
                            ItemRow(item, view.readOnly, vm, onEdit = { editing = item })
                        }
                    }
                }
            }
            if (layout.purchased.isNotEmpty()) {
                item(key = "purchased") {
                    PurchasedSection(layout.purchased, purchasedOpen, view.readOnly, vm, onToggle = { purchasedOpen = !purchasedOpen }, onClear = { confirmClear = true })
                }
            }
            if (layout.isEmpty) {
                item(key = "empty") {
                    Text(
                        "Your list is empty. Type an item and tap its department.",
                        color = BaileysColors.InkMuted,
                        modifier = Modifier.fillMaxWidth().padding(24.dp).testTag("empty"),
                    )
                }
            }
        }
    }
    editing?.let { item -> EditItemSheet(item, vm, onDone = { editing = null }) }
    if (confirmClear) {
        val count = layout.purchased.size
        AlertDialog(
            onDismissRequest = { confirmClear = false },
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            title = { Text(ShoppingList.clearTitle(count)) },
            text = { Text("They're removed from the family list for everyone. Items still to buy stay on the list.") },
            confirmButton = {
                Button(onClick = { confirmClear = false; purchasedOpen = false; vm.clearPurchased() }, modifier = Modifier.testTag("clear_confirm")) { Text("Clear") }
            },
            dismissButton = { TextButton(onClick = { confirmClear = false }, modifier = Modifier.testTag("clear_cancel")) { Text("Cancel") } },
        )
    }
}

/** Type an item, tap its department: it is added there and the field clears for the next item. */
@Composable
private fun EntryPanel(vm: FamilyViewModel) {
    var draft by remember { mutableStateOf("") }
    var draftError by remember { mutableStateOf<String?>(null) }
    OutlinedTextField(
        value = draft,
        onValueChange = {
            draft = it
            draftError = null
        },
        placeholder = { Text("Add an item, then tap its department") },
        label = { Text("Grocery item") },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        modifier = Modifier.fillMaxWidth().testTag("item_input"),
    )
    ShoppingList.departments.chunked(2).forEach { pair ->
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            pair.forEach { c ->
                val label = ShoppingList.label(c)
                OutlinedButton(
                    onClick = {
                        draftError = vm.add(draft, c)
                        draft = ShoppingList.draftAfterAdd(draft, draftError)
                    },
                    colors = ButtonDefaults.outlinedButtonColors(containerColor = BaileysColors.Mint),
                    contentPadding = PaddingValues(horizontal = 8.dp),
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 44.dp)
                        .semantics { contentDescription = "Add to $label" }
                        .testTag("add:${c.name}"),
                ) {
                    Icon(painterResource(ShoppingList.icon(c)), contentDescription = null, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(label)
                }
            }
        }
    }
    Message(draftError)
}

@Composable
private fun DepartmentHeader(section: DepartmentSection) {
    val label = ShoppingList.label(section.category)
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier
            .padding(start = 4.dp, top = 14.dp, bottom = 6.dp)
            .semantics { heading() }
            .testTag("dept:${section.category.name}"),
    ) {
        Icon(painterResource(ShoppingList.icon(section.category)), contentDescription = null, tint = BaileysColors.InkMuted, modifier = Modifier.size(18.dp))
        Text(label.uppercase(), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold, color = BaileysColors.InkMuted)
        Text("· ${section.items.size}", style = MaterialTheme.typography.labelLarge, color = BaileysColors.InkMuted)
    }
}

@Composable
private fun ItemCard(content: @Composable () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(Color.White)
            .border(1.dp, BaileysColors.Line, RoundedCornerShape(12.dp)),
    ) { content() }
}

/** One tap anywhere on the row checks the item off (or back on); the ⋮ menu has Edit and Delete. */
@Composable
private fun ItemRow(item: ProjectedItem, readOnly: Boolean, vm: FamilyViewModel, onEdit: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp).testTag("item:${item.name}"),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .weight(1f)
                .heightIn(min = 52.dp)
                .toggleable(value = item.checked, enabled = !readOnly, role = Role.Checkbox) { vm.setChecked(item.itemId, it) }
                .padding(start = 4.dp),
        ) {
            Checkbox(checked = item.checked, onCheckedChange = null, enabled = !readOnly, modifier = Modifier.padding(12.dp).testTag("check:${item.name}"))
            Text(
                item.name + if (item.sync == SyncMark.PENDING) "  (waiting)" else "",
                style = MaterialTheme.typography.bodyLarge,
                modifier = Modifier.testTag("name:${item.name}"),
            )
        }
        if (!readOnly) {
            Box {
                IconButton(onClick = { menu = true }, modifier = Modifier.testTag("menu:${item.name}")) {
                    Icon(painterResource(R.drawable.ic_more_vert), contentDescription = "More actions for ${item.name}", tint = BaileysColors.InkMuted)
                }
                // A menu is its own window: expose its test tags too (the harness reads resource IDs).
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, modifier = Modifier.semantics { testTagsAsResourceId = true }) {
                    DropdownMenuItem(text = { Text("Edit") }, onClick = { menu = false; onEdit() }, modifier = Modifier.testTag("edit:${item.name}"))
                    DropdownMenuItem(
                        text = { Text("Delete", color = MaterialTheme.colorScheme.error) },
                        onClick = { menu = false; vm.delete(item.itemId) },
                        modifier = Modifier.testTag("delete:${item.name}"),
                    )
                }
            }
        }
    }
}

/** Checked items: collapsed by default; unchecking puts the same item back in its department. */
@Composable
private fun PurchasedSection(
    items: List<ProjectedItem>,
    open: Boolean,
    readOnly: Boolean,
    vm: FamilyViewModel,
    onToggle: () -> Unit,
    onClear: () -> Unit,
) {
    Spacer(Modifier.height(18.dp))
    ItemCard {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(role = Role.Button, onClickLabel = if (open) "Hide purchased items" else "Show purchased items", onClick = onToggle)
                .padding(horizontal = 16.dp)
                .semantics { stateDescription = if (open) "Expanded" else "Collapsed" }
                .testTag("purchased_toggle"),
        ) {
            Icon(painterResource(R.drawable.ic_purchased), contentDescription = null, tint = BaileysColors.Forest)
            Text("Purchased items · ${items.size}", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
            Icon(
                painterResource(R.drawable.ic_chevron_down),
                contentDescription = null,
                tint = BaileysColors.InkMuted,
                modifier = Modifier.rotate(if (open) 180f else 0f),
            )
        }
        if (open) {
            items.forEach { item ->
                HorizontalDivider(color = BaileysColors.Line)
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp)
                        .toggleable(value = true, enabled = !readOnly, role = Role.Checkbox) { vm.putBack(item.itemId) }
                        .padding(start = 4.dp)
                        .testTag("purchased:${item.name}"),
                ) {
                    Checkbox(checked = true, onCheckedChange = null, enabled = !readOnly, modifier = Modifier.padding(12.dp).testTag("check:${item.name}"))
                    Column {
                        Text(
                            item.name,
                            style = MaterialTheme.typography.bodyLarge,
                            color = BaileysColors.InkMuted,
                            textDecoration = TextDecoration.LineThrough,
                            modifier = Modifier.testTag("name:${item.name}"),
                        )
                        Text(ShoppingList.label(item.category), style = MaterialTheme.typography.bodySmall, color = BaileysColors.InkMuted)
                    }
                }
            }
            if (!readOnly) {
                HorizontalDivider(color = BaileysColors.Line)
                Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.End) {
                    OutlinedButton(onClick = onClear, modifier = Modifier.heightIn(min = 44.dp).testTag("clear_purchased")) { Text("Clear purchased items") }
                }
            }
        }
    }
}

/** Edit an item's name and department; Save sends only what changed. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EditItemSheet(item: ProjectedItem, vm: FamilyViewModel, onDone: () -> Unit) {
    var name by remember(item.itemId) { mutableStateOf(item.name) }
    var category by remember(item.itemId) { mutableStateOf(item.category) }
    var error by remember(item.itemId) { mutableStateOf<String?>(null) }
    ModalBottomSheet(onDismissRequest = onDone, modifier = Modifier.semantics { testTagsAsResourceId = true }) {
        Column(
            Modifier.padding(start = 16.dp, end = 16.dp, bottom = 24.dp).imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("Edit item", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
            OutlinedTextField(
                value = name,
                onValueChange = { name = it; error = null },
                label = { Text("Name") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().testTag("edit_name"),
            )
            Text("Department", style = MaterialTheme.typography.labelLarge, color = BaileysColors.InkMuted)
            Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ShoppingList.departments.chunked(2).forEach { pair ->
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        pair.forEach { c ->
                            val selected = c == category
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 44.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .border(if (selected) 2.dp else 1.dp, if (selected) BaileysColors.Forest else BaileysColors.Line, RoundedCornerShape(10.dp))
                                    .background(if (selected) BaileysColors.Mint else Color.White)
                                    .selectable(selected = selected, role = Role.RadioButton) { category = c }
                                    .padding(horizontal = 8.dp)
                                    .testTag("edit_dept:${c.name}"),
                            ) {
                                RadioButton(selected = selected, onClick = null)
                                Spacer(Modifier.width(8.dp))
                                Text(ShoppingList.label(c))
                            }
                        }
                    }
                }
            }
            Message(error)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(onClick = onDone, modifier = Modifier.testTag("edit_cancel")) { Text("Cancel") }
                Spacer(Modifier.width(8.dp))
                Button(
                    onClick = {
                        error = vm.edit(item, name, category)
                        if (error == null) onDone()
                    },
                    modifier = Modifier.testTag("edit_save"),
                ) { Text("Save") }
            }
        }
    }
}

/**
 * R1b: the owner's trial countdown. WP-B: a calm view-only indicator once the server confirmed read-only, and a
 * neutral "paused" note when only the owner's estimate has passed. Neither is error-coloured.
 */
@Composable
private fun TrialBanner(view: FamilyView, isOwner: Boolean) {
    when {
        view.confirmedReadOnly -> Text(WonInJaeCopy.VIEW_ONLY, color = BaileysColors.ForestDark, modifier = Modifier.testTag("read_only_banner"))
        view.editingPaused -> Text(WonInJaeCopy.PAUSED, color = BaileysColors.InkMuted, modifier = Modifier.testTag("paused_banner"))
        isOwner -> {
            val days = view.trialDaysLeft ?: return
            Text(if (days == 1L) "Trial: 1 day left" else "Trial: $days days left", modifier = Modifier.testTag("trial_banner"))
        }
    }
}

/**
 * WP-B, Operation Won In-Jae (Addendum A): shown once per account and family on this device, after the server
 * confirmed read-only. One action; Back also acknowledges; tapping outside does nothing. No purchase element.
 * The text scrolls, so it stays readable at large font sizes.
 */
@Composable
private fun TrialEndedDialog(vm: FamilyViewModel) {
    AlertDialog(
        onDismissRequest = vm::acknowledgeTrialEnded,
        properties = DialogProperties(dismissOnClickOutside = false),
        modifier = Modifier.semantics { testTagsAsResourceId = true }.testTag("trial_ended"),
        title = { Text(WonInJaeCopy.TITLE, modifier = Modifier.semantics { heading() }.testTag("trial_ended_title")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(WonInJaeCopy.BODY, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("trial_ended_body"))
            }
        },
        confirmButton = {
            Button(onClick = vm::acknowledgeTrialEnded, modifier = Modifier.testTag("trial_ended_view_list")) { Text(WonInJaeCopy.ACTION) }
        },
    )
}

/**
 * WP-B R2-N02 (D-LEGAL-1): the public legal pages, in the system browser. On the signed-out screen and in the
 * account area (wherever Delete account is offered). Links only; accepting the terms is a separate legal track.
 */
@Composable
private fun LegalLinksSection() {
    val uri = LocalUriHandler.current
    Text(LegalLinks.HEADING, style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() }.testTag("legal_heading"))
    LegalLinks.LINKS.forEach { (label, url) ->
        TextButton(
            onClick = { runCatching { uri.openUri(url) } }, // no browser installed: nothing happens, nothing crashes
            modifier = Modifier.testTag("legal:" + url.substringAfterLast('/')),
        ) { Text(label) }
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
    if (ui.isChild) {
        // WP-A Slice 2: a child account changes no name, joins, starts or leaves no family (the server refuses too).
        Text("Settings", style = MaterialTheme.typography.titleMedium)
        Text(ChildCopy.CHILD_MANAGED, modifier = Modifier.testTag("child_managed"))
        TextButton(onClick = vm::requestSignOut, modifier = Modifier.testTag("sign_out")) { Text("Sign out") }
        DeleteAccountEntry(vm)
        LegalLinksSection()
        return
    }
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
    LegalLinksSection()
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

/** WP-A Slice 2: the guardian confirms with their password (both commands need a recent sign-in). */
@Composable
private fun ChildActionDialog(prompt: ChildActionPrompt, vm: FamilyViewModel) {
    var password by remember { mutableStateOf("") }
    val name = prompt.child.name ?: "your child"
    AlertDialog(
        onDismissRequest = vm::cancelChildAction,
        modifier = Modifier.semantics { testTagsAsResourceId = true },
        title = {
            val t = when {
                prompt.reinvite -> ChildCopy.reinviteTitle(name)
                prompt.delete -> ChildCopy.deleteTitle(name)
                else -> ChildCopy.removeTitle(name)
            }
            Text(t, modifier = Modifier.testTag("child_action_title"))
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    when {
                        prompt.reinvite -> ChildCopy.reinviteBody(name)
                        prompt.delete -> ChildCopy.deleteBody(name)
                        else -> ChildCopy.removeBody(name, prompt.child.ageGroup == "CHILD_11_12")
                    },
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text(ChildCopy.YOUR_PASSWORD) },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                    modifier = Modifier.fillMaxWidth().testTag("child_action_password"),
                )
                prompt.message?.let { Text(it, modifier = Modifier.testTag("child_action_message")) }
            }
        },
        confirmButton = {
            Button(onClick = { vm.confirmChildAction(password) }, enabled = !prompt.busy, modifier = Modifier.testTag("child_action_confirm")) {
                Text(
                    when {
                        prompt.reinvite -> ChildCopy.INVITE_AGAIN
                        prompt.delete -> ChildCopy.DELETE_CHILD
                        else -> ChildCopy.REMOVE_ACCESS
                    },
                )
            }
        },
        dismissButton = { TextButton(onClick = vm::cancelChildAction, enabled = !prompt.busy, modifier = Modifier.testTag("child_action_cancel")) { Text("Cancel") } },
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
