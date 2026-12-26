/**
 * Request validation for Slice 1 commands. Requests are strict: unknown keys are
 * rejected, so no body field can stand in for server-derived values (uid, epoch, state).
 */
import { API_VERSION } from "./envelope.js";
import { DomainError } from "./errors.js";

// Lowercase canonical form only, so one operation cannot have two idempotency keys.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const DISPLAY_NAME_MAX_CODE_POINTS = 50;

// PL-5: control characters (includes \t \n \r), format characters (includes ZWSP, ZWJ,
// bidi controls, BOM), line/paragraph separators, lone surrogates, and Hangul fillers
// that render as blank.
const FORBIDDEN_IN_DISPLAY_NAME = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}ᅟᅠㅤﾠ]/u;

export function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

/** The opId to echo in a response: only a valid caller-supplied value, never arbitrary input. */
export function echoableOpId(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const opId = (data as Record<string, unknown>)["opId"];
  return isUuidV4(opId) ? opId : null;
}

function invalid(field: string, reason: string): DomainError {
  return new DomainError("VALIDATION_FAILED", { field, reason });
}

function asPlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(field, "NOT_AN_OBJECT");
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], prefix: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw invalid(prefix ? `${prefix}.${key}` : key, "UNKNOWN_FIELD");
  }
}

function checkApiVersion(obj: Record<string, unknown>): void {
  const v = obj["apiVersion"];
  if (v === undefined) throw invalid("apiVersion", "MISSING");
  if (typeof v !== "string") throw invalid("apiVersion", "NOT_A_STRING");
  if (v !== API_VERSION) throw new DomainError("API_VERSION_UNSUPPORTED", { supported: API_VERSION });
}

export type DisplayNameCheck =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: "NOT_A_STRING" | "FORBIDDEN_CHARACTER" | "EMPTY" | "TOO_LONG" };

/** PL-5, shared by request validation and by the stored-value check in account.getSession (HB-2). */
export function checkDisplayName(value: unknown): DisplayNameCheck {
  if (typeof value !== "string") return { ok: false, reason: "NOT_A_STRING" };
  if (FORBIDDEN_IN_DISPLAY_NAME.test(value)) return { ok: false, reason: "FORBIDDEN_CHARACTER" };
  const trimmed = value.trim();
  if (trimmed === "") return { ok: false, reason: "EMPTY" };
  if ([...trimmed].length > DISPLAY_NAME_MAX_CODE_POINTS) return { ok: false, reason: "TOO_LONG" };
  return { ok: true, value: trimmed };
}

export function validateDisplayName(value: unknown): string {
  const checked = checkDisplayName(value);
  if (!checked.ok) throw invalid("payload.displayName", checked.reason);
  return checked.value;
}

export interface CreateFamilyRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly payload: { readonly displayName?: string };
}

/** Raw request kept alongside the parsed one: the idempotency hash covers what the caller sent. */
export interface Parsed<T> {
  readonly request: T;
  readonly raw: Record<string, unknown>;
}

export function parseCreateFamilyRequest(data: unknown): Parsed<CreateFamilyRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "payload"], "");
  if (!isUuidV4(obj["opId"])) throw invalid("opId", obj["opId"] === undefined ? "MISSING" : "NOT_A_UUID_V4");
  const payload = asPlainObject(obj["payload"], "payload");
  rejectUnknownKeys(payload, ["displayName"], "payload");
  const request: CreateFamilyRequest =
    "displayName" in payload
      ? { apiVersion: API_VERSION, opId: obj["opId"], payload: { displayName: validateDisplayName(payload["displayName"]) } }
      : { apiVersion: API_VERSION, opId: obj["opId"], payload: {} };
  return { request, raw: obj };
}

export interface GetSessionRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string | null;
}

export function parseGetSessionRequest(data: unknown): GetSessionRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId"], "");
  // Reads need no opId (API §3); one that is supplied must still be well-formed.
  if (obj["opId"] !== undefined && !isUuidV4(obj["opId"])) throw invalid("opId", "NOT_A_UUID_V4");
  return { apiVersion: API_VERSION, opId: (obj["opId"] as string | undefined) ?? null };
}

// --- WP-03 Slice 3 lifecycle requests (A2 candidate §A2.1-§A2.4). Flat fields as A2 lists them;
// strict like Slice 1, so no body field can stand in for a server-derived value. ---

/** Firestore auto-IDs are 20 alphanumerics; anything with "/" could address another document. */
const FAMILY_ID = /^[A-Za-z0-9]{1,128}$/;
/** 32 random bytes, base64url without padding (persistence/confirmationTokens.ts). */
const CONFIRMATION_TOKEN = /^[A-Za-z0-9_-]{43}$/;

function checkFamilyId(obj: Record<string, unknown>): string {
  const v = obj["familyId"];
  if (v === undefined) throw invalid("familyId", "MISSING");
  if (typeof v !== "string" || !FAMILY_ID.test(v)) throw invalid("familyId", "MALFORMED");
  return v;
}

function checkFamilyEpoch(obj: Record<string, unknown>): number {
  const v = obj["familyEpoch"];
  if (v === undefined) throw invalid("familyEpoch", "MISSING");
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) throw invalid("familyEpoch", "NOT_A_POSITIVE_INTEGER");
  return v;
}

function checkOpId(obj: Record<string, unknown>): string {
  const v = obj["opId"];
  if (!isUuidV4(v)) throw invalid("opId", v === undefined ? "MISSING" : "NOT_A_UUID_V4");
  return v;
}

function checkConfirmationToken(obj: Record<string, unknown>): string {
  const v = obj["confirmationToken"];
  if (v === undefined) throw invalid("confirmationToken", "MISSING");
  if (typeof v !== "string" || !CONFIRMATION_TOKEN.test(v)) throw invalid("confirmationToken", "MALFORMED");
  return v;
}

export interface FamilyMutationRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly familyId: string;
  readonly familyEpoch: number;
}

export interface ConfirmedFamilyMutationRequest extends FamilyMutationRequest {
  readonly confirmationToken: string;
}

/** families.close and families.waiveRecovery: `{apiVersion, opId, familyId, familyEpoch, confirmationToken}`. */
export function parseConfirmedFamilyMutation(data: unknown): Parsed<ConfirmedFamilyMutationRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "confirmationToken"], "");
  const request: ConfirmedFamilyMutationRequest = {
    apiVersion: API_VERSION,
    opId: checkOpId(obj),
    familyId: checkFamilyId(obj),
    familyEpoch: checkFamilyEpoch(obj),
    confirmationToken: checkConfirmationToken(obj),
  };
  return { request, raw: obj };
}

/** families.restore: `{apiVersion, opId, familyId, familyEpoch}`. */
export function parseFamilyMutation(data: unknown): Parsed<FamilyMutationRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch"], "");
  const request: FamilyMutationRequest = {
    apiVersion: API_VERSION,
    opId: checkOpId(obj),
    familyId: checkFamilyId(obj),
    familyEpoch: checkFamilyEpoch(obj),
  };
  return { request, raw: obj };
}

export interface ClosureStatusRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string | null;
  readonly familyId: string;
}

/** families.getClosureStatus: `{apiVersion, familyId}`; a read, so `opId` is optional (API §3). */
export function parseClosureStatusRequest(data: unknown): ClosureStatusRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId"], "");
  if (obj["opId"] !== undefined && !isUuidV4(obj["opId"])) throw invalid("opId", "NOT_A_UUID_V4");
  return { apiVersion: API_VERSION, opId: (obj["opId"] as string | undefined) ?? null, familyId: checkFamilyId(obj) };
}

// --- A2-D4 families.prepareLifecycleConfirmation: `{apiVersion, opId, familyId, action}`. No
// familyEpoch: the token binds to the server epoch read at issuance. ---

export interface PrepareConfirmationRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly familyId: string;
  readonly action: "CLOSE" | "WAIVE_RECOVERY";
}

export function parsePrepareConfirmationRequest(data: unknown): Parsed<PrepareConfirmationRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "action"], "");
  const opId = checkOpId(obj);
  const familyId = checkFamilyId(obj);
  const action = obj["action"];
  if (action === undefined) throw invalid("action", "MISSING");
  if (action !== "CLOSE" && action !== "WAIVE_RECOVERY") throw invalid("action", "NOT_ALLOWED");
  return { request: { apiVersion: API_VERSION, opId, familyId, action }, raw: obj };
}

// --- BC-FAMILY-SYNC-01 (Sync Contract Rev 2): invites and items. Strict like every other request:
// unknown keys are rejected, so no body field can stand in for a server-derived value. ---

/** Categories of the S2a domain core (android/core/model offline/Identifiers.kt `Category`). */
export const ITEM_CATEGORIES = ["PRODUCE", "DAIRY", "DRY", "FROZEN", "MISC", "MEAT"] as const;
export type ItemCategory = (typeof ITEM_CATEGORIES)[number];

export const ITEM_NAME_MAX_CODE_POINTS = 100;

/**
 * The ratified item-name rules, mirrored from android/core/model offline/ItemName.kt: reject unpaired
 * surrogates, blank names, line breaks, other control characters (Cc) and bidi embedding, override and
 * isolate controls; at most 100 code points after trimming the ends; the user's spelling is kept.
 * NOT implemented (W-03 OPEN, as on Android): canonical name keys, case or accent folding and
 * duplicate-name detection.
 */
export function validateItemName(value: unknown, field: string): string {
  if (typeof value !== "string") throw invalid(field, "NOT_A_STRING");
  if (/\p{Cs}/u.test(value)) throw invalid(field, "UNPAIRED_SURROGATE");
  const trimmed = value.trim();
  if (trimmed === "") throw invalid(field, "BLANK");
  if (/[\n\r\u0085\u2028\u2029]/u.test(trimmed)) throw invalid(field, "LINE_BREAK");
  if (/\p{Cc}/u.test(trimmed)) throw invalid(field, "CONTROL_CHARACTER");
  if (/[\u202A-\u202E\u2066-\u2069]/u.test(trimmed)) throw invalid(field, "BIDI_CONTROL");
  if ([...trimmed].length > ITEM_NAME_MAX_CODE_POINTS) throw invalid(field, "TOO_LONG");
  return trimmed;
}

function checkCategory(value: unknown, field: string): ItemCategory {
  if (typeof value !== "string" || !(ITEM_CATEGORIES as readonly string[]).includes(value)) throw invalid(field, "NOT_ALLOWED");
  return value as ItemCategory;
}

function checkUuidField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (!isUuidV4(v)) throw invalid(key, v === undefined ? "MISSING" : "NOT_A_UUID_V4");
  return v;
}

/** invites.create: `{apiVersion, opId, familyId, familyEpoch}`, the same shape as families.restore. */
export const parseInviteCreateRequest = parseFamilyMutation;

/** Invite codes: 16 characters of Crockford base32 (80 random bits), typed by people. */
export const INVITE_CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/;

export interface InviteAcceptRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly code: string;
}

/** invites.accept: `{apiVersion, opId, code}`. The family and its epoch are resolved by the server. */
export function parseInviteAcceptRequest(data: unknown): Parsed<InviteAcceptRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "code"], "");
  const opId = checkOpId(obj);
  const code = obj["code"];
  if (code === undefined) throw invalid("code", "MISSING");
  if (typeof code !== "string" || !INVITE_CODE.test(code)) throw invalid("code", "MALFORMED");
  return { request: { apiVersion: API_VERSION, opId, code }, raw: obj };
}

export interface ItemRequest extends FamilyMutationRequest {
  readonly itemId: string;
  /**
   * BC-RET-01 contract amendment: the original creation time of the operation (Unix epoch ms, from the
   * device clock when the change was made; set once, unchanged on every retry). Required on every item
   * mutation. Missing or malformed: VALIDATION_FAILED. Judged against server time in the transaction.
   */
  readonly operationCreatedAtMs: number;
}

/** BC-RET-01: a positive safe integer (Unix epoch milliseconds). */
function checkOperationCreatedAtMs(obj: Record<string, unknown>): number {
  const v = obj["operationCreatedAtMs"];
  if (v === undefined) throw invalid("operationCreatedAtMs", "MISSING");
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw invalid("operationCreatedAtMs", "MALFORMED");
  return v;
}

export interface ItemAddRequest extends ItemRequest {
  readonly name: string;
  readonly category: ItemCategory;
}

/** items.add: `{apiVersion, opId, familyId, familyEpoch, itemId, name, category}`. */
export function parseItemAddRequest(data: unknown): Parsed<ItemAddRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "itemId", "name", "category", "operationCreatedAtMs"], "");
  return {
    request: {
      apiVersion: API_VERSION,
      opId: checkOpId(obj),
      familyId: checkFamilyId(obj),
      familyEpoch: checkFamilyEpoch(obj),
      itemId: checkUuidField(obj, "itemId"),
      name: validateItemName(obj["name"], "name"),
      category: checkCategory(obj["category"], "category"),
      operationCreatedAtMs: checkOperationCreatedAtMs(obj),
    },
    raw: obj,
  };
}

export interface ItemPatch {
  readonly name?: string;
  readonly category?: ItemCategory;
  readonly checked?: boolean;
}

export interface ItemEditRequest extends ItemRequest {
  readonly patch: ItemPatch;
}

/**
 * items.edit: `{apiVersion, opId, familyId, familyEpoch, itemId, patch}`. The patch carries only the
 * fields being changed (at least one). `checked` is an explicit value, never a toggle (Rev 2 §4).
 */
export function parseItemEditRequest(data: unknown): Parsed<ItemEditRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "itemId", "patch", "operationCreatedAtMs"], "");
  const opId = checkOpId(obj);
  const familyId = checkFamilyId(obj);
  const familyEpoch = checkFamilyEpoch(obj);
  const itemId = checkUuidField(obj, "itemId");
  const raw = asPlainObject(obj["patch"], "patch");
  rejectUnknownKeys(raw, ["name", "category", "checked"], "patch");
  const patch: { name?: string; category?: ItemCategory; checked?: boolean } = {};
  if ("name" in raw) patch.name = validateItemName(raw["name"], "patch.name");
  if ("category" in raw) patch.category = checkCategory(raw["category"], "patch.category");
  if ("checked" in raw) {
    if (typeof raw["checked"] !== "boolean") throw invalid("patch.checked", "NOT_A_BOOLEAN");
    patch.checked = raw["checked"];
  }
  if (Object.keys(patch).length === 0) throw invalid("patch", "EMPTY");
  const operationCreatedAtMs = checkOperationCreatedAtMs(obj);
  return { request: { apiVersion: API_VERSION, opId, familyId, familyEpoch, itemId, patch, operationCreatedAtMs }, raw: obj };
}

/** items.delete: `{apiVersion, opId, familyId, familyEpoch, itemId}`. */
export interface ItemDeleteRequest extends ItemRequest {
  /**
   * BC-UX-01 contract amendment: "Clear purchased items". When true, the item is deleted only if it
   * is still checked when the server processes the request; otherwise ITEM_NOT_PURCHASED and nothing
   * is written. Absent means the unconditional delete of API v0.4.
   */
  readonly ifChecked: boolean;
}

/** items.delete: `{apiVersion, opId, familyId, familyEpoch, itemId, ifChecked?}`; `ifChecked` may only be `true`. */
export function parseItemDeleteRequest(data: unknown): Parsed<ItemDeleteRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "itemId", "ifChecked", "operationCreatedAtMs"], "");
  if ("ifChecked" in obj && obj["ifChecked"] !== true) throw invalid("ifChecked", "NOT_ALLOWED");
  return {
    request: {
      apiVersion: API_VERSION,
      opId: checkOpId(obj),
      familyId: checkFamilyId(obj),
      familyEpoch: checkFamilyEpoch(obj),
      itemId: checkUuidField(obj, "itemId"),
      ifChecked: obj["ifChecked"] === true,
      operationCreatedAtMs: checkOperationCreatedAtMs(obj),
    },
    raw: obj,
  };
}

export interface ItemUndoDeleteRequest extends ItemRequest {
  readonly deleteOpId: string;
}

/** items.undoDelete: `{apiVersion, opId, familyId, familyEpoch, itemId, deleteOpId}`. */
export function parseItemUndoDeleteRequest(data: unknown): Parsed<ItemUndoDeleteRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "itemId", "deleteOpId", "operationCreatedAtMs"], "");
  return {
    request: {
      apiVersion: API_VERSION,
      opId: checkOpId(obj),
      familyId: checkFamilyId(obj),
      familyEpoch: checkFamilyEpoch(obj),
      itemId: checkUuidField(obj, "itemId"),
      deleteOpId: checkUuidField(obj, "deleteOpId"),
      operationCreatedAtMs: checkOperationCreatedAtMs(obj),
    },
    raw: obj,
  };
}

// --- BC-PLAY-READY-01 R1b (A3-PLAY subset, PL-approved 2026-12-03). Strict like every other request. ---

export interface SetProfileRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly payload: { readonly displayName: string };
}

/** account.setProfile: the caller's own display name (PL-5 rules), nothing else. */
export function parseSetProfileRequest(data: unknown): Parsed<SetProfileRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "payload"], "");
  const opId = checkOpId(obj);
  const payload = asPlainObject(obj["payload"], "payload");
  rejectUnknownKeys(payload, ["displayName"], "payload");
  if (!("displayName" in payload)) throw invalid("payload.displayName", "MISSING");
  return { request: { apiVersion: API_VERSION, opId, payload: { displayName: validateDisplayName(payload["displayName"]) } }, raw: obj };
}

export interface MembersListRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly familyId: string;
}

/** members.list: a read; no opId (an opId that is supplied must still be well-formed, as for reads). */
export function parseMembersListRequest(data: unknown): MembersListRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId"], "");
  if (obj["opId"] !== undefined && !isUuidV4(obj["opId"])) throw invalid("opId", "NOT_A_UUID_V4");
  return { apiVersion: API_VERSION, familyId: checkFamilyId(obj) };
}

export interface InvitePreviewRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly code: string;
}

/** invites.preview: the normalized 16-character code only (clients strip spaces and dashes, uppercase). */
export function parseInvitePreviewRequest(data: unknown): InvitePreviewRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "code"], "");
  if (obj["opId"] !== undefined && !isUuidV4(obj["opId"])) throw invalid("opId", "NOT_A_UUID_V4");
  const code = obj["code"];
  if (code === undefined) throw invalid("code", "MISSING");
  if (typeof code !== "string" || !INVITE_CODE.test(code)) throw invalid("code", "MALFORMED");
  return { apiVersion: API_VERSION, code };
}

export interface MemberRemoveRequest extends FamilyMutationRequest {
  readonly memberRef: string;
}

/** R2 memberRef: 22 base64url characters (an opaque, server-derived membership reference). */
const MEMBER_REF = /^[A-Za-z0-9_-]{22}$/;

/** members.remove: `{apiVersion, opId, familyId, familyEpoch, memberRef}`. Never a uid. */
export function parseMemberRemoveRequest(data: unknown): Parsed<MemberRemoveRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "memberRef"], "");
  const memberRef = obj["memberRef"];
  if (memberRef === undefined) throw invalid("memberRef", "MISSING");
  if (typeof memberRef !== "string" || !MEMBER_REF.test(memberRef)) throw invalid("memberRef", "MALFORMED");
  const request: MemberRemoveRequest = {
    apiVersion: API_VERSION,
    opId: checkOpId(obj),
    familyId: checkFamilyId(obj),
    familyEpoch: checkFamilyEpoch(obj),
    memberRef,
  };
  return { request, raw: obj };
}

export interface AccountDeleteRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
}

/** account.delete: `{apiVersion, opId}` only. The account is always the authenticated caller. */
/** BC-ELIG-01 account.confirmEmail: `{apiVersion, opId}` only; the account is always the caller. */
export function parseConfirmEmailRequest(data: unknown): AccountDeleteRequest {
  return parseAccountDeleteRequest(data);
}

export function parseAccountDeleteRequest(data: unknown): AccountDeleteRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId"], "");
  return { apiVersion: API_VERSION, opId: checkOpId(obj) };
}

// --- WP-A family participation Slice 1 (spec r3 §3.1-§3.7). Strict, like every request above. The
// date of birth and the password are never echoed: a failure names only the field and a reason. ---

const EMAIL_ADDRESS = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
export const PASSWORD_MIN_CODE_POINTS = 8;
export const PASSWORD_MAX_CODE_POINTS = 128;
/** A consent document id (Firestore auto-ID): the opaque child reference a guardian sees. */
const CHILD_REF = /^[A-Za-z0-9]{20}$/;
export const CHILD_AGE_GROUPS = ["CHILD_11_12", "TEEN_13_17"] as const;
export type ChildAgeGroup = (typeof CHILD_AGE_GROUPS)[number];

function checkEmail(obj: Record<string, unknown>): string {
  const v = obj["email"];
  if (v === undefined) throw invalid("email", "MISSING");
  if (typeof v !== "string") throw invalid("email", "NOT_A_STRING");
  const e = v.trim().toLowerCase();
  if (e.length > 254 || !EMAIL_ADDRESS.test(e)) throw invalid("email", "MALFORMED");
  return e;
}

function checkPassword(obj: Record<string, unknown>): string {
  const v = obj["password"];
  if (v === undefined) throw invalid("password", "MISSING");
  if (typeof v !== "string") throw invalid("password", "NOT_A_STRING");
  const n = [...v].length;
  if (n < PASSWORD_MIN_CODE_POINTS) throw invalid("password", "TOO_SHORT");
  if (n > PASSWORD_MAX_CODE_POINTS) throw invalid("password", "TOO_LONG");
  return v;
}

export interface AccountRegisterRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  /** Used only for the age verdict inside this request; never stored, logged or returned. */
  readonly dateOfBirth: string;
  readonly email: string;
  readonly password: string;
}

export function parseAccountRegisterRequest(data: unknown): AccountRegisterRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "dateOfBirth", "email", "password"], "");
  const opId = checkOpId(obj);
  const dob = obj["dateOfBirth"];
  if (dob === undefined) throw invalid("dateOfBirth", "MISSING");
  if (typeof dob !== "string") throw invalid("dateOfBirth", "NOT_A_STRING");
  return { apiVersion: API_VERSION, opId, dateOfBirth: dob, email: checkEmail(obj), password: checkPassword(obj) };
}

export interface ChildInviteRequest extends FamilyMutationRequest {
  readonly childName: string;
  readonly email: string;
  readonly ageGroup: ChildAgeGroup;
}

export function parseChildInviteRequest(data: unknown): Parsed<ChildInviteRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "childName", "email", "ageGroup", "guardianDeclaration"], "");
  const opId = checkOpId(obj);
  const familyId = checkFamilyId(obj);
  const familyEpoch = checkFamilyEpoch(obj);
  const name = checkDisplayName(obj["childName"]);
  if (!name.ok) throw invalid("childName", obj["childName"] === undefined ? "MISSING" : name.reason);
  const ageGroup = obj["ageGroup"];
  if (typeof ageGroup !== "string" || !(CHILD_AGE_GROUPS as readonly string[]).includes(ageGroup)) throw invalid("ageGroup", "NOT_ALLOWED");
  // The guardian declaration (spec r3 §1.2): "I am this child's parent or legal guardian and I authorize ...".
  if (obj["guardianDeclaration"] !== true) throw invalid("guardianDeclaration", "REQUIRED");
  const request: ChildInviteRequest = {
    apiVersion: API_VERSION,
    opId,
    familyId,
    familyEpoch,
    childName: name.value,
    email: checkEmail(obj),
    ageGroup: ageGroup as ChildAgeGroup,
  };
  return { request, raw: obj };
}

export interface ChildRefRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly childRef: string;
}

export function parseChildRefRequest(data: unknown): Parsed<ChildRefRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "childRef"], "");
  const opId = checkOpId(obj);
  const ref = obj["childRef"];
  if (typeof ref !== "string" || !CHILD_REF.test(ref)) throw invalid("childRef", ref === undefined ? "MISSING" : "MALFORMED");
  return { request: { apiVersion: API_VERSION, opId, childRef: ref }, raw: obj };
}

export function parseChildrenListRequest(data: unknown): GetSessionRequest {
  return parseGetSessionRequest(data);
}

export interface ChildRedeemRequest {
  readonly apiVersion: typeof API_VERSION;
  /** Random, generated by the redeeming phone and never shown: the redemption's lease holder. */
  readonly opId: string;
  readonly code: string;
  readonly email: string;
  readonly password: string;
}

export function parseChildRedeemRequest(data: unknown): ChildRedeemRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "code", "email", "password"], "");
  const opId = checkOpId(obj);
  const code = obj["code"];
  if (typeof code !== "string" || !INVITE_CODE.test(code)) throw invalid("code", "MALFORMED");
  return { apiVersion: API_VERSION, opId, code, email: checkEmail(obj), password: checkPassword(obj) };
}

/** children.activate: `{apiVersion, opId}`; the child account is always the authenticated caller. */
export function parseChildActivateRequest(data: unknown): AccountDeleteRequest {
  return parseAccountDeleteRequest(data);
}

// --- WP-A family participation Slice 4 (spec r7 §11). ---

/** children.reinvite: the removed child's childRef and the guardian's current family. */
export interface ChildReinviteRequest extends FamilyMutationRequest {
  readonly childRef: string;
}

export function parseChildReinviteRequest(data: unknown): Parsed<ChildReinviteRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "familyId", "familyEpoch", "childRef"], "");
  const opId = checkOpId(obj);
  const familyId = checkFamilyId(obj);
  const familyEpoch = checkFamilyEpoch(obj);
  const ref = obj["childRef"];
  if (typeof ref !== "string" || !CHILD_REF.test(ref)) throw invalid("childRef", ref === undefined ? "MISSING" : "MALFORMED");
  return { request: { apiVersion: API_VERSION, opId, familyId, familyEpoch, childRef: ref }, raw: obj };
}

/** children.rejoin: `{apiVersion, opId, code}`; the account is always the authenticated caller. */
export interface ChildRejoinRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly code: string;
}

export function parseChildRejoinRequest(data: unknown): Parsed<ChildRejoinRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "code"], "");
  const opId = checkOpId(obj);
  const code = obj["code"];
  if (typeof code !== "string" || !INVITE_CODE.test(code)) throw invalid("code", "MALFORMED");
  return { request: { apiVersion: API_VERSION, opId, code }, raw: obj };
}

/** children.setAgeGroup: 11-12 to 13-17 only, so TEEN_13_17 is the only accepted value. */
export interface ChildSetAgeGroupRequest extends ChildRefRequest {
  readonly ageGroup: "TEEN_13_17";
}

export function parseChildSetAgeGroupRequest(data: unknown): Parsed<ChildSetAgeGroupRequest> {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "childRef", "ageGroup"], "");
  const opId = checkOpId(obj);
  const ref = obj["childRef"];
  if (typeof ref !== "string" || !CHILD_REF.test(ref)) throw invalid("childRef", ref === undefined ? "MISSING" : "MALFORMED");
  if (obj["ageGroup"] !== "TEEN_13_17") throw invalid("ageGroup", "NOT_ALLOWED");
  return { request: { apiVersion: API_VERSION, opId, childRef: ref, ageGroup: "TEEN_13_17" }, raw: obj };
}

/** account.confirmAdult / account.requestAdulthood: the date of birth is used for the verdict only, never stored. */
export interface DateOfBirthRequest {
  readonly apiVersion: typeof API_VERSION;
  readonly opId: string;
  readonly dateOfBirth: string;
}

export function parseDateOfBirthRequest(data: unknown): DateOfBirthRequest {
  const obj = asPlainObject(data, "request");
  checkApiVersion(obj);
  rejectUnknownKeys(obj, ["apiVersion", "opId", "dateOfBirth"], "");
  const opId = checkOpId(obj);
  const dob = obj["dateOfBirth"];
  if (dob === undefined) throw invalid("dateOfBirth", "MISSING");
  if (typeof dob !== "string") throw invalid("dateOfBirth", "NOT_A_STRING");
  return { apiVersion: API_VERSION, opId, dateOfBirth: dob };
}
