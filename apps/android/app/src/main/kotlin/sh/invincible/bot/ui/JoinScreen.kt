@file:OptIn(androidx.compose.material3.ExperimentalMaterial3ExpressiveApi::class)

package sh.invincible.bot.ui

import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import sh.invincible.bot.app.AppModel
import sh.invincible.bot.app.JoinModel
import sh.invincible.bot.app.JoinModel.Stage
import sh.invincible.bot.core.Connect
import sh.invincible.bot.core.ThisDevice

/**
 * Joining your node, one calm screen with one way on at its foot, as the PWA's pairing and connect pages and the Apple
 * app's JoinView do it. The field takes an invite (paste it, or open it on this phone: Ask to join, compare the six-digit
 * code with the one your node shows, approve it there), or your node's address, where its foot then offers what the node
 * offers: Continue with Google, GitHub or Cloudflare under "Sign in to <host>", in the phone's browser, whose answer comes
 * back here (Easy Connect: JoinModel, core/SignIn.kt). A link opened on this phone fills the field and asks its node
 * nothing until you tap Continue. The invite's secret and this phone's key never leave it.
 */
@Composable
fun JoinScreen(app: AppModel) {
    val model = app.join
    val handed by app.handed.collectAsState()
    val s by model.state.collectAsState()

    LaunchedEffect(handed) {
        handed?.let {
            model.take(it)
            app.handed.value = null
        }
    }
    // The node the field names is asked what it offers once the field rests on it (0.4 s), and never one a link put there
    // until you go on.
    val ask = model.toAsk(s)
    LaunchedEffect(ask) {
        if (ask == null) return@LaunchedEffect
        delay(400)
        model.look(ask)
    }

    val stage = s.stage
    val node = model.target(s) as? JoinModel.Target.Node
    val offered = model.offered(s)
    val waits = model.waitsForYou(s)

    // What it says scrolls; the one way on is a bar at its foot that rides the keyboard, so it is on the screen above it while
    // the link is pasted, on a small phone with large type too (the lead's word of 29 November 2026; held by perf.ts).
    Column(
        Modifier
            .fillMaxSize()
            .systemBarsPadding()
            .imePadding(),
    ) {
        Column(
            Modifier
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(Space.s6),
            verticalArrangement = Arrangement.spacedBy(Space.s4),
        ) {
            Spacer(Modifier.height(Space.s10))
            // (Its beam stands 16 dp inside its box: drawn on the words' own edge.)
            Box(Modifier.offset(x = (-16).dp)) { AppMark(56.dp) }
            Text("Join your node", style = MaterialTheme.typography.headlineLargeEmphasized, modifier = Modifier.semantics { heading() })
            when (stage) {
                is Stage.Waiting -> Waiting(stage)
                is Stage.SigningIn -> SigningIn(stage, s, model, app)
                is Stage.SignedIn -> SignedIn(stage)
                Stage.Approved -> Said("Approved and verified. Welcome to the fleet.")
                Stage.RefusedKey -> {
                    Problem("This ${ThisDevice.kind}'s key is in the fleet already, but its node doesn't take it now. Forget the key here, then join again with a fresh invite or sign in.")
                    OutlinedButton(onClick = model::forget, modifier = Modifier.heightIn(min = Space.touch)) { Text("Forget this ${ThisDevice.kind}'s key") }
                }
                Stage.Entering, Stage.Asking -> {
                    Text(
                        "Paste the invite link your node gave you, or open it on this ${ThisDevice.kind}. Or type your node's address to sign in, where it offers that.",
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = s.link,
                        onValueChange = model::edit,
                        enabled = stage == Stage.Entering,
                        label = { Text("Invite link or address") },
                        placeholder = { Text("https://…") },
                        minLines = 2,
                        // (An invite is long: pasted, it scrolls in its field rather than pushing the rest away.)
                        maxLines = 4,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false, imeAction = ImeAction.Next),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    NodeSaid(s, model, node, waits, offered.isEmpty())
                    OutlinedTextField(
                        value = s.name,
                        onValueChange = model::rename,
                        enabled = stage == Stage.Entering,
                        label = { Text("This ${ThisDevice.kind}'s name, as your devices list it") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    s.problem?.let { Problem(it) }
                }
            }
            Spacer(Modifier.height(Space.s4))
            Text(
                "This ${ThisDevice.kind} makes a key of its own, kept in its secure hardware and never sent anywhere. Every request it makes is signed with it.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.align(Alignment.Start),
            )
        }
        Foot(s, model, app, node, offered, waits)
    }
}

/** The screen's one way on, at its foot above the keyboard. */
@Composable
private fun Foot(s: JoinModel.State, model: JoinModel, app: AppModel, node: JoinModel.Target.Node?, offered: List<sh.invincible.bot.core.SsoProvider>, waits: Boolean) {
    val bar = Modifier.fillMaxWidth().padding(horizontal = Space.s6, vertical = Space.s3)
    val full = Modifier.fillMaxWidth().heightIn(min = Space.touch)
    when (val stage = s.stage) {
        Stage.Entering, Stage.Asking -> when {
            // A node a link put in the field, not asked yet: Continue asks it.
            node != null && waits -> Column(bar) {
                Button(onClick = model::lookUp, modifier = full) { Text("Continue") }
            }
            // The node's sign-ins, under the node they sign in to (its host in full, wrapped, never cut): the first in the
            // ink (the screen's one primary), the rest quiet beneath it.
            node != null && offered.isNotEmpty() && s.offer?.origin == node.origin -> Column(bar, verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                Text(
                    buildAnnotatedString {
                        append("Sign in to ")
                        withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(Connect.place(node.origin)) }
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth(),
                )
                offered.forEachIndexed { index, provider ->
                    val go = { app.launch { model.signIn(provider) }; Unit }
                    if (index == 0) {
                        Button(onClick = go, enabled = s.stage == Stage.Entering, modifier = full) { Text("Continue with ${provider.title}") }
                    } else {
                        OutlinedButton(onClick = go, enabled = s.stage == Stage.Entering, modifier = full) { Text("Continue with ${provider.title}") }
                    }
                }
            }
            else -> Column(bar) {
                Button(
                    onClick = { app.launch { model.ask() } },
                    enabled = s.link.isNotBlank() && stage == Stage.Entering && model.target(s) is JoinModel.Target.Invite,
                    modifier = full,
                ) { Text(if (stage == Stage.Asking) "Asking…" else "Ask to join") }
            }
        }
        is Stage.SigningIn -> Column(bar) {
            if (stage.byCode) {
                Button(onClick = { app.launch { model.finishWithCode() } }, enabled = s.code.isNotBlank() && !stage.finishing, modifier = full) {
                    Text(if (stage.finishing) "Finishing…" else "Finish")
                }
            } else {
                OutlinedButton(onClick = model::cancel, enabled = !stage.finishing, modifier = full) { Text("Cancel") }
            }
        }
        is Stage.SignedIn -> Column(bar) {
            Button(onClick = model::carryOn, modifier = full) { Text("Continue") }
        }
        else -> {}
    }
}

/** What the node the field names said of joining there, while it isn't an invite: being asked, nothing to say, or no answer. */
@Composable
private fun NodeSaid(s: JoinModel.State, model: JoinModel, node: JoinModel.Target.Node?, waits: Boolean, nothingOffered: Boolean) {
    val said = when {
        node == null -> model.unsaid(s) ?: return
        waits -> "A link named ${Connect.place(node.origin)}. Nothing is asked of it until you continue."
        s.looking == node.origin -> "Asking ${Connect.place(node.origin)} how to join…"
        s.offer?.origin != node.origin -> return
        s.offer.methods == null -> "Can't reach ${Connect.place(node.origin)}. Check the address, or paste an invite."
        nothingOffered -> "${Connect.place(node.origin)} offers no sign-in. Paste an invite from it instead."
        else -> return
    }
    Text(
        said,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** The sign-in in the browser: what to do there, and, where the browser didn't come back, its code pasted here instead. */
@Composable
private fun SigningIn(stage: Stage.SigningIn, s: JoinModel.State, model: JoinModel, app: AppModel) {
    val place = s.offer?.origin?.let(Connect::place) ?: ""
    Said(
        when {
            stage.finishing -> "Finishing the sign-in with $place…"
            !stage.opened -> "Asking $place to start the sign-in…"
            stage.byCode -> "Sign in with ${stage.provider.title} in your browser. Your node's page then shows a completion code: copy it, and paste it here."
            else -> "Sign in with ${stage.provider.title} in your browser, then connect this ${ThisDevice.kind} on your node's page. Invincible comes back here by itself."
        },
    )
    if (stage.byCode) {
        OutlinedTextField(
            value = s.code,
            onValueChange = model::editCode,
            enabled = !stage.finishing,
            label = { Text("Completion code") },
            placeholder = { Text("ic2.…") },
            // (A machine value: in mono, as DESIGN.md has codes and ids.)
            textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            minLines = 2,
            maxLines = 4,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false, imeAction = ImeAction.Done),
            modifier = Modifier.fillMaxWidth(),
        )
        s.problem?.let { Problem(it) }
        TextButton(onClick = model::cancel, enabled = !stage.finishing, modifier = Modifier.heightIn(min = Space.touch)) { Text("Cancel the sign-in") }
    } else if (stage.opened && !stage.finishing) {
        // Some browsers can't hand a page's answer back to an app: the same sign-in by a code instead.
        TextButton(onClick = { app.launch { model.signIn(stage.provider, byCode = true) } }, modifier = Modifier.heightIn(min = Space.touch)) {
            Text("Didn't come back? Sign in with a code instead")
        }
    }
}

/** Signed in: everyday use now, and the code another device of yours approves the rest by (the web's "One more step"). */
@Composable
private fun SignedIn(stage: Stage.SignedIn) {
    Said("Signed in and verified. This ${ThisDevice.kind} can talk to your agent and read now. To manage your fleet, its keys and how your agent works too, another device of yours must approve it.")
    Text(
        stage.code,
        fontSize = 44.sp,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.semantics { contentDescription = "The code: ${stage.code.replace(" ", "")}" },
    )
    Text(
        "Approve it in Needs you there only if it shows this code, or with invincible pairings on your node.",
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun Waiting(stage: Stage.Waiting) {
    Text("Compare this code with the one your node shows, then approve it there.", style = MaterialTheme.typography.bodyLarge)
    Text(
        stage.code,
        fontSize = 44.sp,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.semantics { contentDescription = "The code: ${stage.code.replace(" ", "")}" },
    )
    Text(
        if (stage.retrying) "The node isn't answering. Asking again…" else "Waiting for your approval on the node.",
        color = if (stage.retrying) LocalBrand.current.needs else MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** A line of what is happening, read out as it changes. */
@Composable
private fun Said(text: String) {
    Text(text, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
}
