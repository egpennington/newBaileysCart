package com.penningtonlabs.baileyscart.core.model.offline

/**
 * Item commands mirror the ratified API v0.4 envelopes (`items.add`, `items.edit`,
 * `items.delete`, `items.undoDelete`). `familyId` and `familyEpoch` come from the owning
 * outbox and operation, so they cannot diverge from the command.
 */
sealed interface ItemCommand {
    val itemId: ItemId

    /** `items.add {itemId, name, category}`. */
    data class Add(override val itemId: ItemId, val name: ItemName, val category: Category) : ItemCommand

    /**
     * `items.edit {itemId, patch}`. At least one field must be present (checked on enqueue).
     * If several are present the server applies them all; field-level merging is not implied.
     * BC-FAMILY-SYNC-01 (Sync Contract Rev 2 section 4): [checked] is an explicit value, never a
     * toggle, so a replay is harmless. Null means "not part of this edit".
     */
    data class Edit(
        override val itemId: ItemId,
        val name: ItemName?,
        val category: Category?,
        val checked: Boolean? = null,
    ) : ItemCommand

    /**
     * `items.delete {itemId}`. BC-UX-01 contract amendment: with [ifChecked] (Clear purchased items)
     * the server deletes the item only if it is still checked when the request arrives; otherwise it
     * answers ITEM_NOT_PURCHASED and keeps the item. The ⋮ menu's Delete stays unconditional.
     */
    data class Delete(override val itemId: ItemId, val ifChecked: Boolean = false) : ItemCommand

    /** `items.undoDelete {deleteOpId}`. It always references the delete operation it reverses. */
    data class UndoDelete(override val itemId: ItemId, val deleteOpId: OpId) : ItemCommand
}

/** The last locally known content of an item, captured when a delete is created so Undo can render it. */
data class ItemImage(val itemId: ItemId, val name: String, val category: Category)
