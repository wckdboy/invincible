package sh.invincible.bot

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.w3c.dom.Element

/**
 * Nothing this app calls is newer than the Android it runs on: lint's NewApi, which follows each check of the version across
 * calls, read from the report that was made for this very run (app/build.gradle.kts).
 */
class NewApiTest {
    @Test fun nothingIsCalledThatTheOldestAndroidItRunsOnDoesNotHave() {
        val report = System.getProperty("invincible.lint")
        assertNotNull("lint's report comes with testDebugUnitTest whole, or with --tests '*NewApi*'", report)
        val issues = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(report!!)).documentElement.getElementsByTagName("issue")
        val found = (0 until issues.length).map { issues.item(it) as Element }.filter { it.getAttribute("id") in HELD }.map { issue ->
            val at = issue.getElementsByTagName("location").item(0) as Element?
            "${issue.getAttribute("id")}: ${issue.getAttribute("message")} (${File(at?.getAttribute("file") ?: "").name}:${at?.getAttribute("line")})"
        }
        assertEquals(emptyList<String>(), found)
    }

    private companion object {
        /** NewApi, and lint's own word that it couldn't read something: then it says nothing of it. */
        val HELD = setOf("NewApi", "LintError", "ParserError")
    }
}
