package sh.invincible.bot.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/*
 * A connected app's asks as they are drawn (core/AppAsk.kt has their words; the web's lib/app-asks.ts): the app first and marked,
 * its label never cut, beside nobody's face.
 */

/** A connected app's place beside its words: a plug, never a face, as no agent of yours speaks. */
@Composable
internal fun AppFace(size: Dp) {
    Box(Modifier.size(size).clip(CircleShape).background(LocalBrand.current.ink.copy(alpha = 0.06f)), contentAlignment = Alignment.Center) {
        Icon(PlugIcon, null, Modifier.size(size / 2), tint = LocalBrand.current.quiet)
    }
}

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

/** What comes first of an app's ask: which app, whole, and that it is no agent of yours that asks. */
@Composable
internal fun AppSays(line: String, note: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
        AppFace(28.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(line, style = Type.title, modifier = Modifier.semantics { heading() })
            Text(note, style = Type.meta, color = LocalBrand.current.needs)
        }
    }
}
