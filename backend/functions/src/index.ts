/**
 * WP-03 callables. Callable names cannot contain "." so API v0.4 command `families.create` is
 * exported as `familiesCreate`, `account.getSession` as `accountGetSession`, and the Slice 3
 * lifecycle commands as `familiesClose`, `familiesGetClosureStatus`, `familiesRestore` and
 * `familiesWaiveRecovery` (A1 naming rule).
 *
 * App Check (BC-PLAY-READY-01 R1a): every callable below uses CALLABLE, which ENFORCES App Check
 * in every runtime except the Functions emulator with a `demo-` project (callable/appCheck.ts).
 *
 * Billing (Substage 3A): the deterministic fake provider is wired ONLY when running under the
 * Functions emulator. Every other runtime gets the fail-closed provider, so no real liability is
 * ever established and no cancellation is ever reported verified. Not deployed (no Gate for it).
 * Slice 3B Stage B1 adds no callable: the billing engine, RTDN processor and purchase binding are
 * internal functions driven by emulator tests (billing/selectProvider.ts keeps the fake demo-only).
 *
 * A2-D4 adds `familiesPrepareLifecycleConfirmation` (families.prepareLifecycleConfirmation). It is
 * LOCAL-ONLY in this sprint: its handler refuses to issue or store anything unless the runtime is the
 * Functions emulator with a `demo-` project. App Check: enforced as for every callable (R1a); the
 * Android client attaches Play Integrity tokens in hosted builds. Nothing is deployed.
 */
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { setGlobalOptions } from "firebase-functions/v2";
import { onCall } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { HOSTED_REGION, RUNTIME_SERVICE_ACCOUNT } from "./hostedProject.js";
import { runDeletionTick, runLifecycleTick } from "./workers/scheduledWork.js";
import type { BillingProvider } from "./billing/provider.js";
import { selectBillingProvider } from "./billing/selectProvider.js";
import { runCallable, runPublicCallable } from "./callable/adapter.js";
import { accountRegisterHandler } from "./commands/accountRegister.js";
import {
  childrenActivateHandler,
  childrenDeleteHandler,
  childrenInviteHandler,
  childrenIssueCodeHandler,
  childrenListHandler,
  childrenRedeemHandler,
  childrenWithdrawHandler,
} from "./commands/children.js";
import {
  accountConfirmAdultHandler,
  accountRequestAdulthoodHandler,
  childrenObjectAdulthoodHandler,
  childrenReinviteHandler,
  childrenRejoinHandler,
  childrenReleaseHandler,
  childrenSetAgeGroupHandler,
} from "./commands/childLifecycle.js";
import { childrenExportHandler, childrenGetHandler, childrenRequestSupportExportHandler } from "./commands/childAccess.js";
import type { ChildrenDeps } from "./commands/children.js";
import { DEMO_EMULATOR_SYNTHETIC_CONSENT, NO_CONSENT_METHODS, firebaseServerAuthPort } from "./persistence/childRecords.js";
import { CHILD_EMAIL_KEYRING_CONFIG, childEmailKeyRingFromSecrets, emulatorChildEmailKeyRing } from "./eligibility/childEmailKeys.js";
import { callableOptions } from "./callable/appCheck.js";
import { accountGetSessionHandler } from "./commands/accountGetSession.js";
import { accountSetProfileHandler } from "./commands/accountSetProfile.js";
import { familiesCloseHandler } from "./commands/familiesClose.js";
import { familiesCreateHandler } from "./commands/familiesCreate.js";
import { familiesGetClosureStatusHandler } from "./commands/familiesGetClosureStatus.js";
import { familiesPrepareLifecycleConfirmationHandler } from "./commands/familiesPrepareLifecycleConfirmation.js";
import { familiesRestoreHandler } from "./commands/familiesRestore.js";
import { familiesWaiveRecoveryHandler } from "./commands/familiesWaiveRecovery.js";
import { invitesPreviewHandler } from "./commands/invitesPreview.js";
import { membersListHandler } from "./commands/membersList.js";
import { membersLeaveHandler } from "./commands/membersLeave.js";
import { membersRemoveHandler } from "./commands/membersRemove.js";
import { accountDeleteHandler } from "./commands/accountDelete.js";
import { firebaseAuthPort } from "./persistence/accountDeletion.js";
import {
  invitesAcceptHandler,
  invitesCreateHandler,
  itemsAddHandler,
  itemsDeleteHandler,
  itemsEditHandler,
  itemsUndoDeleteHandler,
} from "./commands/familySync.js";
import { systemClock } from "./domain/clock.js";
import { accountConfirmEmailHandler } from "./commands/accountConfirmEmail.js";
import { ELIGIBILITY_KEYRING_CONFIG, emulatorKeyRing, keyRingFromSecrets } from "./eligibility/keys.js";
import { firebaseEligibilityAuthPort } from "./persistence/eligibility.js";
import type { EligibilityDeps } from "./persistence/eligibility.js";

// R4a (PL P2, P3): one region for every function, and an instance cap so a fault or abuse cannot
// scale without bound (cost control; Google budgets alert but do not cap). Before any definition.
// CM-WPA-RUNTIME-01: every function runs as the dedicated runtime identity (hostedProject.ts).
export const MAX_INSTANCES = 10;
setGlobalOptions({ region: HOSTED_REGION, maxInstances: MAX_INSTANCES, serviceAccount: RUNTIME_SERVICE_ACCOUNT });

initializeApp();
const db = getFirestore();
const provider: BillingProvider = selectBillingProvider(process.env, db);
/** R1a: App Check enforced except in the demo emulator (callable/appCheck.ts). */
const CALLABLE = callableOptions(process.env);
const deps = { db, clock: systemClock, provider };

// BC-ELIG-01 (architecture document 14 §2): every live eligibility key is its own Secret Manager
// secret, bound ONLY to the eligibility functions (ELIG_CALLABLE) and only outside the demo emulator.
// In the Functions emulator with a `demo-` project, a deterministic test key replaces Secret Manager.
const DEMO_EMULATOR = process.env["FUNCTIONS_EMULATOR"] === "true" && (process.env["GCLOUD_PROJECT"] ?? "").startsWith("demo-");
export const ELIGIBILITY_SECRETS = ELIGIBILITY_KEYRING_CONFIG.keys.map((k) => defineSecret(k.secret));
const ELIG_CALLABLE = DEMO_EMULATOR ? CALLABLE : { ...CALLABLE, secrets: ELIGIBILITY_SECRETS };
const eligibility: EligibilityDeps = {
  keys: () =>
    DEMO_EMULATOR
      ? emulatorKeyRing(process.env["GCLOUD_PROJECT"] ?? "")
      : keyRingFromSecrets((name) => ELIGIBILITY_SECRETS.find((s) => s.name === name)?.value() ?? ""),
  auth: firebaseEligibilityAuthPort(getAuth()),
};

const createFamily = familiesCreateHandler({ db, clock: systemClock, eligibility });
const getSession = accountGetSessionHandler({ db, clock: systemClock });
const closeFamily = familiesCloseHandler(deps);
const getClosureStatus = familiesGetClosureStatusHandler(deps);
const restoreFamily = familiesRestoreHandler(deps);
const waiveRecovery = familiesWaiveRecoveryHandler(deps);
const prepareConfirmation = familiesPrepareLifecycleConfirmationHandler({ ...deps, env: process.env });

export const familiesCreate = onCall(ELIG_CALLABLE, (request) =>
  runCallable("families.create", request, createFamily),
);

export const accountGetSession = onCall(CALLABLE, (request) =>
  runCallable("account.getSession", request, getSession),
);

export const familiesClose = onCall(CALLABLE, (request) =>
  runCallable("families.close", request, closeFamily),
);

export const familiesGetClosureStatus = onCall(CALLABLE, (request) =>
  runCallable("families.getClosureStatus", request, getClosureStatus),
);

export const familiesRestore = onCall(CALLABLE, (request) =>
  runCallable("families.restore", request, restoreFamily),
);

export const familiesWaiveRecovery = onCall(CALLABLE, (request) =>
  runCallable("families.waiveRecovery", request, waiveRecovery),
);

export const familiesPrepareLifecycleConfirmation = onCall(CALLABLE, (request) =>
  runCallable("families.prepareLifecycleConfirmation", request, prepareConfirmation),
);

// BC-FAMILY-SYNC-01 (Sync Contract Rev 2): emulator-only milestone under the PL's Gate C exception.
// Not deployed. Clients read the shared list through the listItems/listMeta rules in firestore.rules.
const syncDeps = { db, clock: systemClock };
const createInvite = invitesCreateHandler(syncDeps);
const acceptInvite = invitesAcceptHandler({ ...syncDeps, eligibility });
const addItem = itemsAddHandler(syncDeps);
const editItem = itemsEditHandler(syncDeps);
const deleteItem = itemsDeleteHandler(syncDeps);
const undoDeleteItem = itemsUndoDeleteHandler(syncDeps);

export const invitesCreate = onCall(CALLABLE, (request) => runCallable("invites.create", request, createInvite));
export const invitesAccept = onCall(ELIG_CALLABLE, (request) => runCallable("invites.accept", request, acceptInvite));

// BC-ELIG-01 account.confirmEmail: binds eligibility using an already verified email (D-NAME-1).
const confirmEmail = accountConfirmEmailHandler({ db, clock: systemClock, eligibility });
export const accountConfirmEmail = onCall(ELIG_CALLABLE, (request) => runCallable("account.confirmEmail", request, confirmEmail));
export const itemsAdd = onCall(CALLABLE, (request) => runCallable("items.add", request, addItem));
export const itemsEdit = onCall(CALLABLE, (request) => runCallable("items.edit", request, editItem));
export const itemsDelete = onCall(CALLABLE, (request) => runCallable("items.delete", request, deleteItem));
export const itemsUndoDelete = onCall(CALLABLE, (request) =>
  runCallable("items.undoDelete", request, undoDeleteItem),
);

// BC-PLAY-READY-01 R1b (A3-PLAY subset, PL-approved 2026-12-03). App Check as for every callable.
const setProfile = accountSetProfileHandler(syncDeps);
const listMembers = membersListHandler(syncDeps);
const previewInvite = invitesPreviewHandler(syncDeps);

export const accountSetProfile = onCall(CALLABLE, (request) => runCallable("account.setProfile", request, setProfile));
export const membersList = onCall(CALLABLE, (request) => runCallable("members.list", request, listMembers));
export const invitesPreview = onCall(CALLABLE, (request) => runCallable("invites.preview", request, previewInvite));

// BC-PLAY-READY-01 R2 (A3-PLAY R2 amendment, PL-approved 2026-12-04). App Check as for every callable.
// account.delete uses the Auth Admin API (the Auth emulator under emulators:exec). The deletion and
// purge workers (workers/deletionWorkers.ts) are internal and not scheduled here: hosted scheduling is R4.
const leaveFamily = membersLeaveHandler(syncDeps);
const removeMember = membersRemoveHandler(syncDeps);
const deleteAccount = accountDeleteHandler({ db, clock: systemClock, provider, auth: firebaseAuthPort(getAuth()) });

export const membersLeave = onCall(CALLABLE, (request) => runCallable("members.leave", request, leaveFamily));
export const membersRemove = onCall(CALLABLE, (request) => runCallable("members.remove", request, removeMember));
export const accountDelete = onCall(CALLABLE, (request) => runCallable("account.delete", request, deleteAccount));

// BC-PLAY-READY-01 R4a: hosted scheduling of the R2 deletion and the WP-03 recovery-deadline work
// (workers/scheduledWork.ts). One instance each, no scheduler retries (the records carry their own
// backoff), and a timeout shorter than the deletion lease (WORK_LEASE_MS). UTC schedules.
export const SCHEDULE_OPTIONS = { timeZone: "Etc/UTC", retryCount: 0, maxInstances: 1, timeoutSeconds: 300 } as const;
const authPort = firebaseAuthPort(getAuth());

export const scheduledDeletionWork = onSchedule({ ...SCHEDULE_OPTIONS, schedule: "every 15 minutes" }, async () => {
  await runDeletionTick({ db, clock: systemClock, auth: authPort });
});

export const scheduledLifecycleWork = onSchedule({ ...SCHEDULE_OPTIONS, schedule: "every 60 minutes" }, async () => {
  await runLifecycleTick({ db, clock: systemClock, provider });
});

// WP-A family participation Slice 1 (spec r3; PL CM-WPA-FAMILY-IMPL-01). Every account is created by the
// server: account.register (adults, neutral age screen) and children.redeem (a consent-bound setup code).
// Both are UNAUTHENTICATED callables with App Check enforced. The keyed child-email hash uses the DEDICATED
// CHILD_EMAIL_HMAC_K1 key (CM-WPA-SLICE1-REVIEW-01 D1), bound only to the three functions below
// (CHILD_CALLABLE); in the demo emulator a deterministic test key replaces Secret Manager. The hosted
// secret is NOT created by this change (provisioning: eligibility/childEmailKeys.ts).
// NO CONSENT METHOD IS ENABLED outside the demo emulator (NO_CONSENT_METHODS, FORGE-pinned): children.invite
// refuses with CONSENT_METHOD_UNAVAILABLE and writes nothing until counsel approves a method. Only the demo
// emulator (Functions emulator + demo- project) uses DEMO_EMULATOR_SYNTHETIC_CONSENT, for local journeys.
export const CHILD_EMAIL_SECRETS = CHILD_EMAIL_KEYRING_CONFIG.keys.map((k) => defineSecret(k.secret));
const CHILD_CALLABLE = DEMO_EMULATOR ? CALLABLE : { ...CALLABLE, secrets: CHILD_EMAIL_SECRETS };
const childEmailKeys = () =>
  DEMO_EMULATOR
    ? emulatorChildEmailKeyRing(process.env["GCLOUD_PROJECT"] ?? "")
    : childEmailKeyRingFromSecrets((name) => CHILD_EMAIL_SECRETS.find((s) => s.name === name)?.value() ?? "");
const serverAuth = firebaseServerAuthPort(getAuth());
const childrenDeps: ChildrenDeps = {
  db,
  clock: systemClock,
  // Slice 2: the demo emulator (local journeys only) uses the synthetic policy; every other runtime, none.
  consent: DEMO_EMULATOR ? DEMO_EMULATOR_SYNTHETIC_CONSENT : NO_CONSENT_METHODS,
  childEmailKeys,
  auth: serverAuth,
  deletion: { provider, auth: authPort },
};
const register = accountRegisterHandler({ db, clock: systemClock, auth: serverAuth, childEmailKeys });
export const accountRegister = onCall(CHILD_CALLABLE, (request) => runPublicCallable("account.register", request, register));
export const childrenRedeem = onCall(CHILD_CALLABLE, (request) => runPublicCallable("children.redeem", request, childrenRedeemHandler(childrenDeps)));
export const childrenInvite = onCall(CHILD_CALLABLE, (request) => runCallable("children.invite", request, childrenInviteHandler(childrenDeps)));
export const childrenIssueCode = onCall(CALLABLE, (request) => runCallable("children.issueCode", request, childrenIssueCodeHandler(childrenDeps)));
export const childrenActivate = onCall(CALLABLE, (request) => runCallable("children.activate", request, childrenActivateHandler(childrenDeps)));
export const childrenList = onCall(CALLABLE, (request) => runCallable("children.list", request, childrenListHandler(childrenDeps)));
export const childrenWithdraw = onCall(CALLABLE, (request) => runCallable("children.withdraw", request, childrenWithdrawHandler(childrenDeps)));
export const childrenDelete = onCall(CALLABLE, (request) => runCallable("children.delete", request, childrenDeleteHandler(childrenDeps)));

// WP-A family participation Slice 4 (spec r7 §11). childrenDeps carries NO `features`: production values only
// (PRODUCTION_CHILD_FEATURES, all off; FORGE-pinned). Re-invitation needs an enabled consent method, so with
// NO_CONSENT_METHODS it refuses in production; parental access and both adulthood paths refuse while their
// flag is off. children.reinvite binds by uid (no email hash), so it needs no child-email secret.
export const childrenReinvite = onCall(CALLABLE, (request) => runCallable("children.reinvite", request, childrenReinviteHandler(childrenDeps)));
export const childrenRejoin = onCall(CALLABLE, (request) => runCallable("children.rejoin", request, childrenRejoinHandler(childrenDeps)));
export const childrenSetAgeGroup = onCall(CALLABLE, (request) => runCallable("children.setAgeGroup", request, childrenSetAgeGroupHandler(childrenDeps)));
export const childrenGet = onCall(CALLABLE, (request) => runCallable("children.get", request, childrenGetHandler(childrenDeps)));
export const childrenExport = onCall(CALLABLE, (request) => runCallable("children.export", request, childrenExportHandler(childrenDeps)));
export const childrenRequestSupportExport = onCall(CALLABLE, (request) => runCallable("children.requestSupportExport", request, childrenRequestSupportExportHandler(childrenDeps)));
export const childrenRelease = onCall(CALLABLE, (request) => runCallable("children.release", request, childrenReleaseHandler(childrenDeps)));
export const childrenObjectAdulthood = onCall(CALLABLE, (request) => runCallable("children.objectAdulthood", request, childrenObjectAdulthoodHandler(childrenDeps)));
export const accountConfirmAdult = onCall(CALLABLE, (request) => runCallable("account.confirmAdult", request, accountConfirmAdultHandler(childrenDeps)));
export const accountRequestAdulthood = onCall(CALLABLE, (request) => runCallable("account.requestAdulthood", request, accountRequestAdulthoodHandler(childrenDeps)));
