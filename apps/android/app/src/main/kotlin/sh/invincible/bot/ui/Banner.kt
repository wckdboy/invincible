package sh.invincible.bot.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import sh.invincible.bot.app.AppModel

/**
 * The banner over the page while the node can't be reached (its live stream down: a dead link is told within seconds),
 * with Retry, and "Reconnected" for a moment once it is again. The web's words (lib/alerts.ts CONNECTION). While it has
 * nothing to say, what passes is said there for a moment ([AppModel.passing]).
 */
@Composable
fun ReachBanner(app: AppModel, modifier: Modifier = Modifier) {
    val link by app.online.collectAsState()
    val problem by app.problem.collectAsState()
    // (Refused, the refusal says what's wrong: the banner says nothing beside it.)
    val online = sh.invincible.bot.core.reachShown(link, refused = sh.invincible.bot.core.refusalShown(problem) != null)
    var said by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(online) {
        when (online) {
            false -> {
                said = UNREACHABLE
                sh.invincible.bot.app.PerfProbe.mark("link lost")
            }
            true -> if (said == UNREACHABLE) {
                said = RECONNECTED
                sh.invincible.bot.app.PerfProbe.mark("link back")
                delay(1_800)
                said = null
            }
            null -> said = null
        }
    }
    val passing by app.passing.collectAsState()
    LaunchedEffect(passing) {
        if (passing == null) return@LaunchedEffect
        delay(4_000)
        app.passing.value = null
    }
    val brand = LocalBrand.current
    AnimatedVisibility(said != null || passing != null, modifier, enter = fadeIn(), exit = fadeOut()) {
        Row(
            Modifier
                .padding(horizontal = 16.dp, vertical = 8.dp)
                .widthIn(max = 560.dp)
                .background(brand.raised, RoundedCornerShape(50))
                .border(1.dp, brand.line, RoundedCornerShape(50))
                // (Retry has its own room at its end; words alone are as far from it as from its start.)
                .padding(start = 14.dp, end = if (said == UNREACHABLE) 4.dp else 16.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(if (said == UNREACHABLE) AlertIcon else CheckIcon, null, Modifier.size(16.dp), tint = brand.ink)
            Text(
                if (said == RECONNECTED) "Reconnected" else if (said == null) passing ?: "" else "Can't reach your agent right now. What you see may be out of date.",
                Modifier.weight(1f, fill = false).padding(vertical = 10.dp),
                color = brand.ink,
                style = androidx.compose.material3.MaterialTheme.typography.bodyMedium,
            )
            if (said == UNREACHABLE) TextButton(onClick = { app.reconnect() }) { Text("Retry", color = brand.ink) }
        }
    }
}

private const val UNREACHABLE = "unreachable"
private const val RECONNECTED = "reconnected"
