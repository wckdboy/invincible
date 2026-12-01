package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** A row's line, [maxLines] at most. Where it is a connected app's ask ([app]: its label, which begins it) the label comes
 * first and whole, however many lines it takes, and what it asks under it, cut as any row's. */
@Composable
internal fun RowLine(line: String, app: String?, style: TextStyle, color: Color, maxLines: Int) {
    if (app == null || !line.startsWith(app)) return Text(line, style = style, color = color, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(app, style = style, color = color)
        line.removePrefix(app).trim().takeIf { it.isNotEmpty() }?.let { Text(it, style = style, color = color, maxLines = maxLines, overflow = TextOverflow.Ellipsis) }
    }
}
