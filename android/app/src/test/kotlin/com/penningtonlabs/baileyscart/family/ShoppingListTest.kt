package com.penningtonlabs.baileyscart.family

import com.penningtonlabs.baileyscart.core.model.offline.Category
import com.penningtonlabs.baileyscart.core.model.offline.ItemId
import com.penningtonlabs.baileyscart.core.model.offline.ItemName
import com.penningtonlabs.baileyscart.core.model.offline.NameValidation
import com.penningtonlabs.baileyscart.core.model.offline.ProjectedItem
import com.penningtonlabs.baileyscart.core.model.offline.SyncMark
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** BC-UX-01 (PL-PP-WP03-88): department sections, hidden empty departments and Purchased items. */
class ShoppingListTest {
    private fun p(name: String, c: Category, checked: Boolean = false) = ProjectedItem(ItemId.random(), name, c, SyncMark.SYNCED, checked)

    @Test fun allSixDepartmentButtonsInTheApprovedOrder() {
        assertEquals(listOf("Produce", "Dairy", "Dry", "Frozen", "Misc", "Meat"), ShoppingList.departments.map(ShoppingList::label))
    }

    @Test fun activeItemsAreGroupedAndEmptyDepartmentsAreLeftOut() {
        val l = ShoppingList.layout(listOf(p("Bananas", Category.PRODUCE), p("Steak", Category.MEAT), p("Milk", Category.DAIRY)))
        assertEquals(listOf(Category.PRODUCE, Category.DAIRY, Category.MEAT), l.departments.map { it.category })
        assertTrue(l.purchased.isEmpty())
    }

    @Test fun checkedItemsMoveToPurchasedWithTheirDepartmentAndIdentity() {
        val milk = p("Milk", Category.DAIRY, checked = true)
        val l = ShoppingList.layout(listOf(milk, p("Bread", Category.DRY)))
        assertEquals(listOf(milk), l.purchased)
        assertEquals(listOf(Category.DRY), l.departments.map { it.category }) // Dairy now empty: hidden
    }

    @Test fun sameNameItemsStayTwoItems() {
        val a = p("IV Drips", Category.MISC)
        val b = p("IV Drips", Category.MISC)
        assertEquals(listOf(a, b), ShoppingList.layout(listOf(a, b)).departments.single().items)
    }

    @Test fun emptyOnlyWhenNothingIsActiveOrPurchased() {
        assertTrue(ShoppingList.layout(emptyList()).isEmpty)
        assertEquals(false, ShoppingList.layout(listOf(p("Tea", Category.DRY, checked = true))).isEmpty)
    }

    @Test fun clearTitleCountsItems() {
        assertEquals("Clear 1 purchased item?", ShoppingList.clearTitle(1))
        assertEquals("Clear 3 purchased items?", ShoppingList.clearTitle(3))
    }

    @Test fun theFieldClearsAfterAnAddButKeepsARefusedName() {
        assertEquals("", ShoppingList.draftAfterAdd("Milk", null))
        assertEquals("  ", ShoppingList.draftAfterAdd("  ", "That name can't be used."))
    }

    @Test fun editPatchHoldsOnlyWhatChanged() {
        val milk = p("Milk", Category.DAIRY, checked = true)
        val same = ShoppingList.editPatch(milk, name("Milk"), Category.DAIRY)
        assertEquals(null to null, same)
        val moved = ShoppingList.editPatch(milk, name("Milk"), Category.MISC)
        assertEquals(null to Category.MISC, moved)
        val renamed = ShoppingList.editPatch(milk, name("Oat milk"), Category.DAIRY)
        assertEquals("Oat milk", renamed.first?.display)
        assertEquals(null, renamed.second)
    }

    private fun name(s: String) = (ItemName.validate(s) as NameValidation.Valid).name
}
