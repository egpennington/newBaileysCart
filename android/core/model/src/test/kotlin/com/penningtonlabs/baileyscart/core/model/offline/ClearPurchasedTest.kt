package com.penningtonlabs.baileyscart.core.model.offline

import com.penningtonlabs.baileyscart.core.model.offline.Fx.A1
import com.penningtonlabs.baileyscart.core.model.offline.Fx.E1
import com.penningtonlabs.baileyscart.core.model.offline.Fx.add
import com.penningtonlabs.baileyscart.core.model.offline.Fx.item
import com.penningtonlabs.baileyscart.core.model.offline.Fx.op
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * BC-UX-01 (PL-PP-WP03-89): Clear purchased items is a conditional delete. Locally it hides an item
 * only while it is still checked; a server refusal (ITEM_NOT_PURCHASED) is terminal and leaves the
 * item on the list from server state. When in doubt, the item stays.
 */
class ClearPurchasedTest {
    private val notPurchased = ServerErrorCode("ITEM_NOT_PURCHASED")
    private fun snap(vararg items: ServerItem) = ServerSnapshot(A1, E1, items.toList())
    private fun srv(n: Int, name: String, checked: Boolean, v: Long = 2) = ServerItem(item(n), name, Category.MISC, v, checked = checked)
    private fun clear(n: Int) = ItemCommand.Delete(item(n), ifChecked = true)
    private fun render(s: ServerSnapshot, o: FamilyOutbox) = (ListProjector.project(s, o) as ProjectionResult.Projected).projection.items

    @Test fun aPendingClearHidesAnItemThatIsStillChecked() {
        val o = FamilyOutbox.empty(A1, E1).q(op(1), clear(1))
        assertEquals(emptyList<ProjectedItem>(), render(snap(srv(1, "Milk", checked = true)), o))
    }

    @Test fun aPendingClearNeverHidesAnItemSomeonePutBack() {
        val o = FamilyOutbox.empty(A1, E1).q(op(1), clear(1))
        val shown = render(snap(srv(1, "Milk", checked = false)), o)
        assertEquals(listOf("Milk" to false), shown.map { it.name to it.checked })
    }

    @Test fun theOrdinaryDeleteStillHidesAnUncheckedItem() {
        val o = FamilyOutbox.empty(A1, E1).q(op(1), ItemCommand.Delete(item(1)))
        assertEquals(emptyList<ProjectedItem>(), render(snap(srv(1, "Milk", checked = false)), o))
    }

    @Test fun aRefusedClearIsTerminalAndTheItemIsShownFromServerState() {
        val (sent, opd) = FamilyOutbox.empty(A1, E1).q(op(1), clear(1)).dispatchNext().sent()
        val rejected = sent.recordRejected(A1, opd.opId, notPurchased).applied()
        assertEquals(OpState.REJECTED_TERMINAL, rejected.state(op(1)))
        assertTrue(rejected.dispatchNext() is Dispatch.Idle) // never retried
        assertEquals(listOf("Milk"), render(snap(srv(1, "Milk", checked = false)), rejected).map { it.name })
    }

    @Test fun mixedClearOneRefusalDoesNotBlockTheOthers() {
        var o = FamilyOutbox.empty(A1, E1).q(op(1), clear(1)).q(op(2), clear(2)).q(op(3), clear(3))
        o.dispatchNext().sent().let { (ob, x) -> o = ob.recordCommitted(A1, x.opId, 3).applied() }
        o.dispatchNext().sent().let { (ob, x) -> o = ob.recordRejected(A1, x.opId, notPurchased).applied() }
        val (ob, third) = o.dispatchNext().sent()
        assertEquals(op(3), third.opId)
        o = ob.recordCommitted(A1, third.opId, 3).applied()
        val after = snap(srv(2, "Saffron", false))
        assertEquals(listOf("Saffron"), render(after, o).map { it.name })
        assertEquals(listOf(op(2)), o.attention.map { it.opId })
    }

    @Test fun anAmbiguousClearIsRetriedWithTheSameRequestIdentity() {
        val (sent, first) = FamilyOutbox.empty(A1, E1).q(op(1), clear(1)).dispatchNext().sent()
        val waiting = sent.recordAmbiguous(A1, first.opId).applied()
        val (_, again) = waiting.dispatchNext().sent()
        assertEquals(first.requestIdentity, again.requestIdentity)
        assertEquals(clear(1), again.command)
    }

    @Test fun aClearOfAnItemAddedOnThisPhoneWaitsForItsAdd() {
        val o = FamilyOutbox.empty(A1, E1).q(op(1), add(item(9), "IV Drips")).q(op(2), ItemCommand.Delete(item(9), ifChecked = true))
        assertEquals(op(1), o.operation(op(2))!!.dependsOn)
    }

    @Test fun duplicateNamesKeepTheirOwnIdentities() {
        val o = FamilyOutbox.empty(A1, E1).q(op(1), add(item(7), "IV Drips")).q(op(2), clear(6))
        val shown = render(snap(srv(6, "IV Drips", checked = true)), o)
        assertEquals(listOf(item(7)), shown.map { it.itemId })
    }
}
