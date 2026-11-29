package sh.invincible.bot.core

/*
 * A task's result, as it ends its thread (the PWA's lib/result.ts; the owner's mockups as inspiration, 29 November
 * 2026: "results end with a headline, a line of detail and one action, not a wall of text"): what the agent said, its
 * first sentence the headline, its second the line of detail, and the rest a tap away (More). Pure (no Android), held
 * to the PWA's own words by the vectors' `results` section (ResultWordsVectorsTest).
 */

object ResultWords {
    data class TaskResult(val headline: String?, val detail: String?, val rest: String?)

    private const val HEADLINE_MAX = 160
    private const val DETAIL_MAX = 240

    private val CODE = Regex("`([^`]*)`")
    private val BOLD = Regex("""\*\*([^*]+)\*\*|__([^_]+)__""")
    private val ITALIC = Regex("""(^|[^\w*])[*_]([^*_\s][^*_]*?)[*_](?=[^\w*]|$)""")
    private val LINK = Regex("""\[([^\]]+)\]\([^)]*\)""")
    private val SPACES = Regex("""\s+""")
    private val ABBREVIATED = Regex("""(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf|incl|approx|no|fig)$""", RegexOption.IGNORE_CASE)
    private val SENTENCE_END = Regex("""[.!?…]["”’)\]]?(?=\s+["“‘(\[]?\p{Lu})""")
    private val PARA_SPLIT = Regex("""\n\s*\n""")
    private val BLOCK = Regex("""^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|```|~~~|>)""")

    /** A line of Markdown, plainly: its inline marks gone (code, emphasis, links), its spaces one each. */
    fun plainLine(text: String): String = text
        .replace(CODE) { it.groupValues[1] }
        .replace(BOLD) { it.groupValues[1] + it.groupValues[2] }
        .replace(ITALIC) { it.groupValues[1] + it.groupValues[2] }
        .replace(LINK) { it.groupValues[1] }
        .replace(SPACES, " ")
        .trim()

    /** A paragraph's sentences, as written: a stop (. ! ? …), perhaps a closing quote or bracket, then space and a
     * capital or opening quote/bracket. Versions, file names, dates and short abbreviations never end a sentence. */
    private fun sentences(paragraph: String): List<String> {
        val out = ArrayList<String>()
        var from = 0
        for (found in SENTENCE_END.findAll(paragraph)) {
            val stop = found.range.last + 1
            if (found.value.startsWith(".") && ABBREVIATED.containsMatchIn(paragraph.substring(from, found.range.first))) continue
            out += paragraph.substring(from, stop).trim()
            from = stop
        }
        val last = paragraph.substring(from).trim()
        if (last.isNotEmpty()) out += last
        return out
    }

    /** The first sentence of what was said, plainly (the given card's line: core/Given.kt). */
    fun firstSentence(text: String): String {
        val first = text.trim().split(PARA_SPLIT).firstOrNull().orEmpty()
        return plainLine(sentences(first).firstOrNull() ?: first)
    }

    fun of(said: String?): TaskResult {
        val text = (said ?: "").trim()
        if (text.isEmpty()) return TaskResult(null, null, null)
        val lines = text.split("\n")
        var cut = lines.indexOfFirst { line -> BLOCK.containsMatchIn(line) }
        val blank = lines.drop(1).indexOfFirst { it.trim().isEmpty() }.let { if (it < 0) -1 else it + 1 }
        cut = when {
            cut >= 0 && blank >= 0 -> minOf(cut, blank)
            cut >= 0 -> cut
            blank >= 0 -> blank
            else -> lines.size
        }
        if (cut == 0) return TaskResult(null, null, text)
        val parts = sentences(lines.take(cut).joinToString("\n"))
        val after = lines.drop(cut).joinToString("\n").trim()
        val headline = plainLine(parts.firstOrNull().orEmpty())
        if (headline.isEmpty() || headline.length > HEADLINE_MAX) return TaskResult(null, null, text)
        val second = parts.getOrNull(1)?.let(::plainLine)
        val detail = second?.takeIf { it.isNotEmpty() && it.length <= DETAIL_MAX }
        val restParts = listOf(
            parts.drop(if (detail != null) 2 else 1).joinToString(" ").trim(),
            after,
        ).filter { it.isNotEmpty() }
        val rest = restParts.joinToString("\n\n").ifEmpty { null }
        return TaskResult(headline, detail, rest)
    }
}
