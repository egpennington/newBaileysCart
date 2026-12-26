/** Firestore document paths (Slice 1 plan §4.1; Slice 3 additions). All are server-written; rules deny clients. */
export const SCHEMA_VERSION = 1;

export const paths = {
  family: (familyId: string) => `families/${familyId}`,
  familyMember: (familyId: string, uid: string) => `families/${familyId}/members/${uid}`,
  usersCollection: "users",
  user: (uid: string) => `users/${uid}`,
  userMemberships: (uid: string) => `users/${uid}/memberships`,
  userMembership: (uid: string, familyId: string) => `users/${uid}/memberships/${familyId}`,
  trialLedger: (uid: string) => `trialLedger/${uid}`,
  /** BC-ELIG-01: email-derived eligibility record (server-only; no uid or email stored). */
  trialEligibilityCollection: "trialEligibility",
  trialEligibility: (recordId: string) => `trialEligibility/${recordId}`,
  idempotency: (key: string) => `idempotency/${key}`,
  familiesCollection: "families",
  familyMembers: (familyId: string) => `families/${familyId}/members`,
  // WP-03 Slice 3 (server-only; firestore.rules denies every client read and write).
  closureCasesCollection: "closureCases",
  closureCase: (caseId: string) => `closureCases/${caseId}`,
  confirmationToken: (tokenHash: string) => `confirmationTokens/${tokenHash}`,
  // A2-D4: one family-scoped pointer naming the only active token, plus the issuance window.
  confirmationPointer: (familyId: string) => `lifecycleConfirmations/${familyId}`,
  familyBilling: (familyId: string) => `familyBilling/${familyId}`,
  ownershipReleaseAudit: (caseId: string) => `ownershipReleaseAudits/${caseId}`,
  reservationCase: (familyId: string) => `reservationCases/${familyId}`,
  // WP-03 Slice 3B Stage B1 (server-only). The binding id is SHA-256(purchaseToken); the delivery
  // id is SHA-256(Pub/Sub messageId). Neither path ever contains a raw token.
  purchaseBinding: (purchaseRef: string) => `purchaseBindings/${purchaseRef}`,
  rtdnDelivery: (deliveryRef: string) => `rtdnDeliveries/${deliveryRef}`,
  // BC-FAMILY-SYNC-01 (Sync Contract Rev 2). `items` and `invites` are server-only. `listItems` and
  // `listMeta/current` are the only documents firestore.rules lets clients read (ACTIVE members).
  familyItem: (familyId: string, itemId: string) => `families/${familyId}/items/${itemId}`,
  familyListItem: (familyId: string, itemId: string) => `families/${familyId}/listItems/${itemId}`,
  familyListItems: (familyId: string) => `families/${familyId}/listItems`,
  familyListMeta: (familyId: string) => `families/${familyId}/listMeta/current`,
  invite: (codeHash: string) => `invites/${codeHash}`,
  /** R1b: the invites.preview rate-limit record for one caller (server-only; rules deny all). */
  invitePreviewThrottle: (uid: string) => `invitePreviewThrottles/${uid}`,
  // BC-PLAY-READY-01 R2 (server-only; rules deny all). One durable content-purge job per family that
  // entered DELETION_PENDING, and one durable deletion record per account (id = SHA-256 of the uid).
  purgeJobsCollection: "purgeJobs",
  purgeJob: (familyId: string) => `purgeJobs/${familyId}`,
  accountDeletionsCollection: "accountDeletions",
  accountDeletion: (recordId: string) => `accountDeletions/${recordId}`,
  // WP-A family participation Slice 1 (server-only; firestore.rules denies every client read and write).
  // One consent record per child invitation (its id is the guardian's opaque childRef), one setup-code
  // record per issued code (id = SHA-256("child-setup:" + code); the code itself is never stored), and
  // rate-limit windows for the unauthenticated callables (id = SHA-256 of a keyed hash or IP; no uid).
  consentsCollection: "consents",
  consent: (consentId: string) => `consents/${consentId}`,
  childSetupCodesCollection: "childSetupCodes",
  childSetupCode: (codeHash: string) => `childSetupCodes/${codeHash}`,
  publicThrottlesCollection: "publicThrottles",
  publicThrottle: (key: string) => `publicThrottles/${key}`,
} as const;

/**
 * WP-A Slice 5 (CM-S5-02/-04): users/{guardian} field holding the guardian's one current support export request.
 * It names the child account (`childUid`), so account deletion removes it, and remainingReferences and WP-D
 * verify (V5r) look for it, when that child is deleted.
 */
export const SUPPORT_REQUEST_FIELD = "supportExportRequest";
export const SUPPORT_REQUEST_CHILD_UID = "supportExportRequest.childUid";
