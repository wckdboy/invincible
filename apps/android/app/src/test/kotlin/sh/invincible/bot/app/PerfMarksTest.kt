package sh.invincible.bot.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Where the app writes its marks for the performance runner (PerfProbe) though it isn't debuggable: the benchmark build
 * alone (its perf_marks set in src/benchmark), so scripts/perf.ts' stream part can count a streaming answer's frames
 * between two of them; a release's is main's, and says nothing.
 */
class PerfMarksTest {
    /** A values file's perf_marks, or null where it sets none. */
    private fun marks(path: String): Boolean? {
        val file = File(path)
        if (!file.exists()) return null
        val bools = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file).getElementsByTagName("bool")
        return (0 until bools.length).map { bools.item(it) }
            .firstOrNull { it.attributes.getNamedItem("name")?.nodeValue == "perf_marks" }
            ?.textContent?.trim()?.toBooleanStrict()
    }

    @Test fun aReleaseWritesNoMarks() {
        assertEquals(false, marks("src/main/res/values/perf.xml"))
        assertFalse(File("src/release/res").exists())
    }

    @Test fun theBenchmarkBuildWritesThem() {
        assertEquals(true, marks("src/benchmark/res/values/perf.xml"))
    }
}
