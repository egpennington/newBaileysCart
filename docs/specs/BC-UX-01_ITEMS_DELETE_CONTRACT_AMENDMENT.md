# BC-UX-01: contract amendment for `items.delete` (Clear purchased items)

**Approval:** Project Lead (penguinPrime), "BC-UX-01 Architecture Approval and Implementation Authorization" (2026-12-11); CipherMuse concurrence. Register v1.32.
**Status:** ratified contract text. **Effective only when BC-UX-01 is implemented, verified (FORGE, GAI D4) and merged.**
**Amends:** `docs/specs/R-04/API_SPEC_v0.4_CANONICAL.md`, rows `items.add`, `items.edit` and `items.delete`, and `docs/specs/R-04/BaileysCart_R04_Authorization_Error_Matrix_v0.4.md` (both kept byte-identical; this document records the changes).

**Principle (PL, 2026-12-11):** preserve customer intent. An unnecessary duplicate is an acceptable inconvenience; silently losing a genuinely needed grocery item is not. When deletion eligibility is uncertain, the item is kept and the client reconciles with server state. There is no automatic deduplication.

## 1. `items.delete`: optional purchased-state condition

| Field | Rule |
|---|---|
| `ifChecked` | Optional. Only the literal `true` is accepted; any other value is `VALIDATION_FAILED` (`ifChecked`, `NOT_ALLOWED`). Absent means the unconditional delete of API v0.4, unchanged. |

**Server behaviour with `ifChecked: true`:** inside the same transaction as the membership, epoch, access and idempotency checks and the write:
- the item does not exist: `ITEM_NOT_FOUND` (unchanged);
- the item is already deleted: satisfied without a second tombstone (unchanged);
- the item is **not checked**: `ITEM_NOT_PURCHASED`, and **nothing is written**, including no idempotency record;
- the item is checked: deleted exactly as an unconditional delete.

The request is identified by `itemId` only. There is no delete by name or category.

## 2. New error

| Code | Canonical | Retryable | Meaning |
|---|---|---|---|
| `ITEM_NOT_PURCHASED` | `failed-precondition` | no | A conditional delete found the item no longer checked; the item was kept. |

## 3. Replay and ambiguous outcomes

- A successful conditional delete stores its response under the operation's idempotency record like any item command. A replay of the same `opId` returns that response and writes nothing.
- A refused conditional delete stores no idempotency record. A replay of the same `opId` (for example after a lost response) is evaluated again against the item's state at that time: still unchecked, refused again; checked again by then, deleted. This matches the rule "delete only if purchased when processed".
- `ifChecked` is part of the request hash: once a delete has succeeded, the same `opId` sent with a different condition is `IDEMPOTENCY_KEY_REUSED`.

## 4. Client behaviour (Android)

- **Clear purchased items** sends one conditional delete per item that is checked on the phone when the person confirms, named by `itemId`.
- The ⋮ menu's **Delete** stays unconditional.
- `ITEM_NOT_PURCHASED` is terminal: the operation is never retried, the item stays on the list from server state, and the phone shows once: "Kept on the list: someone in your family put it back."
- While a conditional delete is queued, the item is hidden only while it is still checked on that phone.

## 5. Corrections to API v0.4 text

- **`items.add`**: "family-wide canonical NameKey uniqueness; duplicate canonical add is satisfied without duplicate item" does not describe the merged backend and is not adopted. **Duplicate item names are allowed:** each add with a new client `itemId` creates its own item (PL, 2026-12-11). An add whose `itemId` already names another item is still `ITEM_ID_CONFLICT`.
- **`items.edit`**: "name collision with different active item rejected" is likewise not adopted. A rename to a name another item has is accepted. "Last server-accepted edit wins for ordinary fields" and "deleted item never resurrected" stand.

## 6. Unchanged

Authentication, verified email, membership, family epoch, read-only access, household isolation, idempotency, the Firestore rules, the storage schema and every other command.
