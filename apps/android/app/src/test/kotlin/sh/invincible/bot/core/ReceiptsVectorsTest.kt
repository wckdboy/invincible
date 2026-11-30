package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Receipts (Receipts.kt) held byte for byte to core-vectors.json's `receipts` section:
 * - `ships`: all 7 shipped task cases (prices known, null, uncounted, unpriced, branch vs pull request)
 * - `marks`: all 4 ship mark cases across Receipts.shipReceipt, Given.rows, and ProofSummary.of
 * - `actions`: all 8 decided approval cases (device, standing order, self, agent caller, loop, failed, approved, denied)
 */
class ReceiptsVectorsTest {
    private val vectors = Json.parse(javaClass.classLoader!!.getResource("core-vectors.json")!!.readText())["receipts"]!!

    private fun expectedReceipt(j: Json?): Receipts.Receipt? {
        if (j == null || j == Json.Null) return null
        return Receipts.Receipt(
            title = j["title"].string!!,
            passed = j["passed"].bool!!,
            line = j["line"].string,
            rows = j["rows"].list.map { r ->
                Receipts.Row(
                    label = r["label"].string!!,
                    value = r["value"].string!!,
                    tech = r["tech"].bool!!,
                )
            },
            link = (j["link"] as? Json.Obj)?.let { l -> Receipts.Link(l["url"].string!!, l["text"].string!!) },
        )
    }

    private fun pricesOf(j: Json?): Map<String, Price>? {
        if (j == null || j == Json.Null) return null
        return j.fields.mapNotNull { (k, v) -> Price.of(v)?.let { k to it } }.toMap()
    }

    @Test fun shipsMatchVectors() {
        val cases = vectors["ships"].list
        assertEquals(7, cases.size)
        for ((index, c) in cases.withIndex()) {
            val task = TeamTask.of(c["task"]!!)
            val agent = c["agent"].string!!
            val prices = pricesOf(c["prices"])
            assertEquals("ship #$index (${task.id})", expectedReceipt(c["receipt"]), Receipts.shipReceipt(task, agent, prices))
        }
    }

    @Test fun marksMatchAcrossReceiptGivenAndProofSummary() {
        val marks = vectors["marks"].list
        assertEquals(4, marks.size)
        val ship0 = vectors["ships"].list[0]["task"]!!
        val baseRecord = (ship0["record"] as? Json.Obj)?.let(TeamTask.Record::of)
        val agents = listOf(Agent("ada", "Ada", "", "engineer", true, 0, 0, null, null))
        for ((index, c) in marks.withIndex()) {
            val shippedJson = c["shipped"]
            val shipped = (shippedJson as? Json.Obj)?.let { s ->
                TeamTask.Shipped(s["url"].string, s["pr"].int, s["pull"].bool ?: true)
            }
            val task = TeamTask(
                id = "m",
                room = "room-m",
                assignee = "ada",
                title = "Restore the last workspace",
                goal = "",
                dependsOn = emptyList(),
                gates = emptyList(),
                status = "done",
                verified = true,
                progress = "",
                output = "",
                error = null,
                createdAt = 1_764_000_000_000L,
                updatedAt = 1_764_000_000_000L,
                record = baseRecord,
                shipped = shipped,
            )
            assertEquals("mark #$index receipt", expectedReceipt(c["receipt"]), Receipts.shipReceipt(task, "Ada", null))
            assertEquals("mark #$index given row", c["row"].string, Given.rows(listOf("m"), listOf(task), agents).first().shipped)
            val summary = ProofSummary.of(task, Steps.proofOf(task.status, task.gates, emptyList()))
            assertEquals("mark #$index summary next", c["summary"]["next"].string, summary.next?.wire)
            val expShipped = (c["summary"]["shipped"] as? Json.Obj)?.let { Ship.Line(it["text"].string!!, it["url"].string) }
            assertEquals("mark #$index summary shipped", expShipped, summary.shipped)
        }
    }

    @Test fun actionsMatchVectors() {
        val cases = vectors["actions"].list
        assertEquals(10, cases.size)
        for ((index, c) in cases.withIndex()) {
            val got = Receipts.actionReceipt(
                action = c["action"]!!,
                deviceName = { id -> if (id == "c_phone") "Ada's iPhone" else null },
                agentName = { id -> if (id == "ada") "Ada" else null },
            )
            assertEquals("action #$index", expectedReceipt(c["receipt"]), got)
        }
    }
}
