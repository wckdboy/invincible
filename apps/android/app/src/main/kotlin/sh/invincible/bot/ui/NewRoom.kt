package sh.invincible.bot.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.core.Json
import sh.invincible.bot.core.ThisDevice
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string

/**
 * A new room, from the list's + (the web's team-forms.ts editRoom, in a sheet): its name and its agents, each a row to
 * tick. Create makes it on the node (POST /api/team/rooms, fleet:admin: the list offers it only where this phone may),
 * with the web's reply budget, 8, and opens it. What the node refuses is said in the sheet.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun NewRoomSheet(app: AppModel, close: () -> Unit, made: (String) -> Unit) {
    val table by app.table.collectAsState()
    val agents = table.snapshot?.agents.orEmpty()
    var name by rememberSaveable { mutableStateOf("") }
    var chosen by remember { mutableStateOf(setOf<String>()) }
    var problem by remember { mutableStateOf<String?>(null) }
    var making by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    fun create() {
        val client = app.client ?: run {
            problem = "This ${ThisDevice.kind} isn't connected to its node."
            return
        }
        making = true
        problem = null
        scope.launch {
            val got = runCatching { client.post("/api/team/rooms", Json.obj("name" to name.trim(), "members" to Json.arr(chosen.toList()), "turnBudget" to 8)) }
            making = false
            got.fold(
                onSuccess = { answer -> answer["room"]["id"].string?.let(made) ?: run { problem = "The node made no room." } },
                onFailure = { problem = it.message ?: "The node didn't make the room." },
            )
        }
    }
    ModalBottomSheet(onDismissRequest = close, sheetState = rememberFullSheet(), containerColor = MaterialTheme.colorScheme.surface) {
        // Create stays at the sheet's foot, above the gesture bar and the keyboard (the lead's word of 28 November 2026: with
        // ten agents it sat below the fold); the name and the agents scroll above it.
        val scroll = rememberScrollState()
        Column(Modifier.fillMaxWidth().imePadding()) {
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(scroll).padding(horizontal = Space.margin).padding(bottom = Space.s3),
                verticalArrangement = Arrangement.spacedBy(Space.s3),
            ) {
                Text("New room", style = Type.title, modifier = Modifier.semantics { heading() })
                Text("These agents share this conversation and coordinate within its reply budget.", style = Type.body, color = MaterialTheme.colorScheme.onSurfaceVariant)
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it.take(100) },
                    label = { Text("Name") },
                    placeholder = { Text("e.g. Product studio") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text("Agents", style = Type.meta, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (agents.isEmpty()) Text("No agents yet: make one first, with + and New agent.", style = Type.body, color = MaterialTheme.colorScheme.onSurfaceVariant)
                for (agent in agents) {
                    val on = agent.id in chosen
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .toggleable(value = on, role = Role.Checkbox, onValueChange = { chosen = if (it) chosen + agent.id else chosen - agent.id })
                            .heightIn(min = 48.dp)
                            .padding(end = Space.s2),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(Space.s3),
                    ) {
                        Checkbox(checked = on, onCheckedChange = null)
                        AgentMarkView(agent.id, agent.avatar, 28.dp)
                        Text(agent.name, style = Type.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            // (A line over its foot while the agents scroll under it; drawn or not, it takes its place, so nothing moves.)
            Hairline(Modifier.alpha(if (scroll.canScrollForward || scroll.canScrollBackward) 1f else 0f))
            problem?.let { Problem(it) }
            Button(
                onClick = ::create,
                enabled = name.isNotBlank() && chosen.isNotEmpty() && !making,
                modifier = Modifier.fillMaxWidth().padding(horizontal = Space.margin).padding(top = Space.s3, bottom = Space.s4).heightIn(min = 48.dp),
            ) {
                Text(if (making) "Creating…" else "Create room")
            }
        }
    }
}
