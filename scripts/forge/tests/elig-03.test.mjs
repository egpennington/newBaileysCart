// BC-ELIG-03 (D-ELIG-3; contract amendment v0.1; PL-PP-WP03-107, -112; negative control NC-291).
// Static guards that run on every FORGE path, including the fast documentation-only path:
// - invites.accept decides with the canonical accessModeFor, never a direct trialEndsAt comparison (§4);
// - the decision time is captured inside the transaction callback (§4.3);
// - the access check sits after ALREADY_MEMBER and before FAMILY_FULL and the writes (§5);
// - the error contract and the Android mapping and copy are present (§6, §9);
// - the test-only seam is never wired in production (index.ts).
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const SYNC = 'backend/functions/src/commands/familySync.ts';

/** The body of invitesAcceptHandler, up to the next exported function. */
function acceptBody(src) {
  const start = src.indexOf('export function invitesAcceptHandler(');
  assert.ok(start >= 0, 'invitesAcceptHandler exists');
  const next = src.indexOf('\nexport ', start + 1);
  return src.slice(start, next < 0 ? undefined : next);
}

describe('BC-ELIG-03 invites.accept access decision', () => {
  test('the decision uses the canonical accessModeFor, not a direct trialEndsAt comparison (NC-291 detector)', () => {
    const src = read(SYNC);
    const fn = src.slice(src.indexOf('export function assertInviteAcceptAccess('), src.indexOf('export interface InviteAcceptData'));
    assert.match(fn, /const access = accessModeFor\(family, nowMillis\);/, 'BC-ELIG-03 §4: canonical accessModeFor decides (NC-291 detector)');
    assert.doesNotMatch(fn, /trialEndsAtMillis\s*[<>]=?|nowMillis\s*[<>]=?/, 'BC-ELIG-03 §4: no direct expiry comparison (NC-291 detector)');
    const body = acceptBody(src);
    assert.match(body, /assertInviteAcceptAccess\(/, 'invitesAcceptHandler calls the access decision');
    assert.doesNotMatch(body, /trialEndsAt[^;\n]*\.toMillis\(\)\s*[<>]=?|[<>]=?\s*trialEndsAt/, 'no direct trialEndsAt comparison in invitesAcceptHandler');
  });

  test('the decision time is captured inside the transaction callback', () => {
    const body = acceptBody(read(SYNC));
    const tx = body.indexOf('db.runTransaction(');
    const now = body.indexOf('const nowMillis = deps.clock.nowMillis();');
    assert.ok(tx >= 0 && now > tx, 'BC-ELIG-03 §4.3: nowMillis is read inside each transaction attempt');
    assert.equal(body.split('deps.clock.nowMillis()').length - 1, 1, 'one clock read, inside the callback');
  });

  test('precedence: ALREADY_MEMBER, then the access check, then FAMILY_FULL and the eligibility writes', () => {
    const body = acceptBody(read(SYNC));
    const already = body.indexOf('throw new DomainError("ALREADY_MEMBER")');
    const access = body.indexOf('assertInviteAcceptAccess(');
    const full = body.indexOf('throw new DomainError("FAMILY_FULL")');
    const elig = body.indexOf('loadEligibility(tx');
    const consume = body.indexOf('tx.update(inviteRef');
    assert.ok(already > 0 && access > already && full > access && elig > access && consume > access, 'BC-ELIG-03 §5 order');
  });

  test('error contract: INVITE_FAMILY_READ_ONLY is failed-precondition, non-retryable', () => {
    assert.match(read('backend/functions/src/contract/errors.ts'), /INVITE_FAMILY_READ_ONLY: \{ canonical: "failed-precondition", retryable: false, message: "Family is read-only\." \}/);
  });

  test('the test-only seam is never set in production wiring', () => {
    assert.doesNotMatch(read('backend/functions/src/index.ts'), /afterAcceptReads/);
  });
});

describe('BC-ELIG-03 Android join flow', () => {
  const flow = read('android/app/src/main/kotlin/com/penningtonlabs/baileyscart/family/JoinFlow.kt');
  test('INVITE_FAMILY_READ_ONLY maps to the approved copy', () => {
    assert.match(flow, /"INVITE_FAMILY_READ_ONLY" -> set\(JoinState\.Problem\(TRIAL_ENDED, TRIAL_ENDED_TITLE\)\)/);
    assert.match(flow, /TRIAL_ENDED_TITLE = "This family's trial has ended"/);
    assert.match(flow, /This family can't accept new members right now because its free trial has ended\./);
    assert.match(flow, /This invitation has not affected your eligibility for your own free trial\./);
  });
  test('unknown non-retryable codes keep the generic fallback (older and newer builds)', () => {
    assert.match(flow, /else -> set\(JoinState\.Problem\(if \(r\.retryable\) UNREACHABLE else INVALID\)\)/);
  });
});
