package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.R
import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.ItemName
import com.penningtonlabs.baileyscart.core.model.offline.ProjectedItem

/*
 * BC-UX-01: how the shopping list is arranged on screen, kept free of Compose so it is unit-tested.
 * The six departments are fixed and appear in the approved order (the Category enum's order).
 * There is no progress figure of any kind (PL decision).
 */

/** One department section of active (not yet purchased) items. Departments with no items are not listed. */
data class DepartmentSection(val category: Category, val items: List<ProjectedItem>)

data class ShoppingLayout(
    /** Active items by department, in the fixed department order; empty departments are left out. */
    val departments: List<DepartmentSection>,
    /** Checked items, kept with their own identity and department until cleared or unchecked. */
    val purchased: List<ProjectedItem>,
) {
    val isEmpty: Boolean get() = departments.isEmpty() && purchased.isEmpty()
}

object ShoppingList {
    /** All six department buttons, always, in the approved order. */
    val departments: List<Category> = Category.entries

    /**
     * Splits the projected list (already sorted by department, then name) into active department
     * sections and the purchased items. Nothing is merged or removed: two items with the same name
     * stay two items.
     */
    fun layout(items: List<ProjectedItem>): ShoppingLayout {
        val active = items.filter { !it.checked }
        val sections = departments.mapNotNull { c ->
            active.filter { it.category == c }.takeIf { it.isNotEmpty() }?.let { DepartmentSection(c, it) }
        }
        return ShoppingLayout(sections, items.filter { it.checked })
    }

    fun label(c: Category): String = when (c) {
        Category.PRODUCE -> "Produce"
        Category.DAIRY -> "Dairy"
        Category.DRY -> "Dry"
        Category.FROZEN -> "Frozen"
        Category.MISC -> "Misc"
        Category.MEAT -> "Meat"
    }

    fun icon(c: Category): Int = when (c) {
        Category.PRODUCE -> R.drawable.ic_dept_produce
        Category.DAIRY -> R.drawable.ic_dept_dairy
        Category.DRY -> R.drawable.ic_dept_dry
        Category.FROZEN -> R.drawable.ic_dept_frozen
        Category.MISC -> R.drawable.ic_dept_misc
        Category.MEAT -> R.drawable.ic_dept_meat
    }

    /** After a department tap: the field clears for the next item, unless the name was refused. */
    fun draftAfterAdd(draft: String, error: String?): String = if (error == null) "" else draft

    /**
     * Edit sends only what changed (null = unchanged), so a family member's concurrent check-off or
     * other change is not overwritten. Both null means there is nothing to send.
     */
    fun editPatch(current: ProjectedItem, name: ItemName, category: Category): Pair<ItemName?, Category?> =
        name.takeIf { it.display != current.name } to category.takeIf { it != current.category }

    fun clearTitle(count: Int): String = if (count == 1) "Clear 1 purchased item?" else "Clear $count purchased items?"
}
