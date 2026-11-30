package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

/** The list's rows: the one whose page is beside it on a tablet looks chosen, and no other does. */
class HomeRowLookTest {
    // A chosen row was on the same grey as your agent's, which always has its card: two rows looked chosen (seen 30 November).
    @Test fun theChosenRowIsOneStepPastYourAgentsCardWhoeverItIs() {
        for (brand in listOf(Light, Dark)) {
            assertEquals(Color.Transparent, homeRowFill(brand, pinned = false, selected = false))
            assertEquals(brand.raised, homeRowFill(brand, pinned = true, selected = false))
            assertEquals(brand.active, homeRowFill(brand, pinned = false, selected = true))
            assertEquals(brand.active, homeRowFill(brand, pinned = true, selected = true))
            assertNotEquals(brand.raised, brand.active)
        }
    }

    @Composable
    private fun row(pinned: Boolean, selected: Boolean) = HomeRowView("Designer", "Finished “Restore the last workspace”", "10:40 PM", "New", selected, face = { Spacer(Modifier.size(44.dp)) }, pinned = pinned) {}

    /** Choosing one moves nothing: its face, its words and the rows under it stay where they are. */
    @Test fun choosingARowMovesNothing() {
        fun words(chosen: Int) = LayoutProbe(280) { Column { for (i in 0..2) row(pinned = i == 0, selected = i == chosen) } }.words.map { it.words to it.at }
        assertEquals(9, words(-1).size)
        for (chosen in 0..2) assertEquals(words(-1), words(chosen))
    }
}
