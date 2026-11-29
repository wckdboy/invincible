package sh.invincible.bot.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import sh.invincible.bot.core.Receipts
import java.util.Locale

/*
 * A receipt card (DESIGN.md "The receipt", core/Receipts.kt, the web's ui/receipt.ts): after a ship or an approval,
 * one calm raised card (never outlined; red only where it failed; still) saying what was done, by whom, with what
 * proof and at what cost, with machine values in mono and counts/money/durations in tabular sans.
 */

@Composable
internal fun ReceiptCard(
    receipt: Receipts.Receipt,
    modifier: Modifier = Modifier,
    wholeReceipt: String? = null,
) {
    val brand = LocalBrand.current
    val context = LocalContext.current
    val verdictColor = if (receipt.passed) brand.ink else brand.danger
    val markFg = if (receipt.passed) brand.paper else Color.White
    val full = remember(wholeReceipt) {
        val trimmed = wholeReceipt?.trim().orEmpty()
        val lines = trimmed.lines().filter { it.isNotBlank() }
        if (lines.size > 1 || trimmed.length > 200) trimmed else null
    }
    var showWhole by rememberSaveable(full) { mutableStateOf(false) }

    Column(
        modifier
            .fillMaxWidth()
            .clip(MaterialTheme.shapes.large)
            .background(brand.raised)
            .padding(Space.s4)
            .semantics { contentDescription = listOfNotNull(receipt.title, receipt.line).joinToString(": ") },
        verticalArrangement = Arrangement.spacedBy(Space.s2),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.s2),
        ) {
            Box(Modifier.size(18.dp).clip(CircleShape).background(verdictColor), contentAlignment = Alignment.Center) {
                Icon(if (receipt.passed) CheckIcon else CrossIcon, null, Modifier.size(12.dp), tint = markFg)
            }
            Text(receipt.title, style = Type.section, color = verdictColor)
        }
        receipt.line?.let { line ->
            Text(line, style = Type.rowTitle.copy(fontWeight = FontWeight.SemiBold), color = brand.ink)
        }
        if (receipt.rows.isNotEmpty()) {
            Column(Modifier.padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                for (row in receipt.rows) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(Space.s3),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            row.label.uppercase(Locale.ROOT),
                            style = Type.eyebrow,
                            color = brand.quiet,
                            modifier = Modifier.widthIn(min = 72.dp).padding(top = 2.dp),
                        )
                        Text(
                            row.value,
                            style = if (row.tech) Type.mono else Type.meta,
                            color = brand.quiet,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        if (full != null) {
            Row(
                Modifier
                    .heightIn(min = 44.dp)
                    .clickable { showWhole = !showWhole }
                    .semantics(mergeDescendants = true) {
                        role = Role.Button
                        stateDescription = if (showWhole) "Expanded" else "Collapsed"
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text("The whole receipt", style = Type.small, color = brand.quiet)
                Icon(ChevronIcon, null, Modifier.size(14.dp).rotate(if (showWhole) 90f else 0f), tint = brand.quiet)
            }
            if (showWhole) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .clip(MaterialTheme.shapes.small)
                        .background(brand.paper)
                        .padding(Space.s3),
                ) {
                    Text(full, style = Type.mono, color = brand.ink)
                }
            }
        }
        receipt.link?.let { link ->
            Box(Modifier.padding(top = Space.s1)) {
                ActionButton(
                    text = link.text,
                    onClick = { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.url))) },
                    primary = false,
                    icon = ExternalIcon,
                )
            }
        }
    }
}
