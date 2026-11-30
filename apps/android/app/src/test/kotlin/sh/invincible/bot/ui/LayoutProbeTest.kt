package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Text
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** The layout probe measures what Compose would lay out, sees words over words, and passes over nothing it can't measure. */
class LayoutProbeTest {
    @Test fun itMeasuresColumnsRowsWeightsAndPaddingAsComposeLaysThemOut() {
        val probe = LayoutProbe(200) {
            Column(Modifier.fillMaxWidth().padding(10.dp)) {
                Row(Modifier.fillMaxWidth()) {
                    Text("title", Modifier.weight(1f))
                    Text("end")
                }
                Spacer(Modifier.size(7.dp))
                Text("under", Modifier.align(Alignment.End))
            }
        }
        // (Words are 8 a character, in lines of 20.)
        assertEquals(listOf("title" to IntRect(10, 10, 166, 30), "end" to IntRect(166, 10, 190, 30), "under" to IntRect(150, 37, 190, 57)), probe.words.map { it.words to it.at })
        assertEquals(emptyList<String>(), probe.overlaps)
    }

    @Test fun wordsWrapInTheWidthTheyHaveAndGrowWithTheTextSize() {
        assertEquals(IntRect(0, 0, 80, 60), LayoutProbe(80) { Text("as many as twenty-five ..") }.words.single().at)
        assertEquals(IntRect(0, 0, 80, 80), LayoutProbe(80, fontScale = 2f) { Text("ten is two") }.words.single().at)
    }

    @Test fun itSeesOneThingOverAnother() {
        val probe = LayoutProbe(200) {
            Box(Modifier.fillMaxWidth()) {
                Text("an answer")
                Text("its card", Modifier.padding(top = 10.dp))
            }
        }
        assertEquals(listOf("\"an answer\" at 0,0 72x20 over \"its card\" at 0,10 64x20"), probe.overlaps.take(1))
        assertEquals(emptyList<String>(), LayoutProbe(200) { Column { Text("an answer"); Text("its card") } }.overlaps)
    }

    @Test fun itSeesAWordBrokenForWantOfWidth() {
        assertEquals(1, LayoutProbe(40) { Text("a desktop") }.broken.size)
        assertEquals(emptyList<String>(), LayoutProbe(56) { Text("a desktop") }.broken)
        assertEquals(emptyList<String>(), LayoutProbe(72) { Text("packages/core/src") }.broken)
        // (Cut on its one line with an ellipsis, as it is meant to be.)
        assertEquals(emptyList<String>(), LayoutProbe(40) { Text("a desktop", maxLines = 1) }.broken)
    }

    @Test fun itSeesWordsCutForWantOfLines() {
        assertEquals(1, LayoutProbe(80) { Text("as many as twenty-five ..", maxLines = 2) }.cut.size)
        assertEquals(emptyList<String>(), LayoutProbe(80) { Text("as many as twenty-five ..", maxLines = 3) }.cut)
    }

    @Test fun aWidthIsCappedOnlyByACapBeforeTheFill() {
        fun across(m: Modifier) = LayoutProbe(1000) { Box { Spacer(m) } }.parts.last().at.width
        assertEquals(760, across(Modifier.widthIn(max = 760.dp).fillMaxWidth()))
        assertEquals(1000, across(Modifier.fillMaxWidth().widthIn(max = 760.dp)))
    }

    @Test fun itStopsAtAPartItCannotMeasure() {
        assertThrows(Throwable::class.java) { LayoutProbe(200) { LazyColumn(Modifier.width(100.dp).fillMaxSize()) { item { Text("a") } } } }
    }
}
