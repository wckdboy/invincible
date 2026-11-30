package sh.invincible.bot.ui

import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.ui.unit.sp
import org.junit.Assert.assertEquals
import org.junit.Test

class TypeTest {
    /** What is said is set as the app's own text (Type.body) wherever it is: Material spaces its text and labels out by up to 0.5 sp. */
    @OptIn(ExperimentalMaterial3ExpressiveApi::class)
    @Test fun wordsAreSetWithNoSpaceBetweenTheirLettersWhereverTheyAre() {
        val t = invincibleTypography()
        val said = mapOf(
            "bodyLarge" to t.bodyLarge, "bodyMedium" to t.bodyMedium, "bodySmall" to t.bodySmall,
            "labelLarge" to t.labelLarge, "labelMedium" to t.labelMedium, "labelSmall" to t.labelSmall,
            "labelLargeEmphasized" to t.labelLargeEmphasized, "labelMediumEmphasized" to t.labelMediumEmphasized, "labelSmallEmphasized" to t.labelSmallEmphasized,
            "bodyLargeEmphasized" to t.bodyLargeEmphasized, "bodyMediumEmphasized" to t.bodyMediumEmphasized, "bodySmallEmphasized" to t.bodySmallEmphasized,
        )
        for ((name, style) in said) {
            assertEquals(name, Type.body.letterSpacing, style.letterSpacing)
            assertEquals("$name's figures", "tnum", style.fontFeatureSettings)
        }
        assertEquals(0.sp, Type.body.letterSpacing)
    }
}
