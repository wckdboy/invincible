package sh.invincible.bot.core

import java.io.File
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThisDeviceTest {
    @After fun backToAPhone() { ThisDevice.kind = "phone" }

    @Test fun aTabletIsSixHundredDpAtItsNarrowest() {
        assertEquals("phone", ThisDevice.kindOf(411))
        assertEquals("phone", ThisDevice.kindOf(599))
        assertEquals("tablet", ThisDevice.kindOf(600))
        assertEquals("tablet", ThisDevice.kindOf(1000))
    }

    @Test fun itIsCalledWhatItIs() {
        assertEquals("This phone is already in the fleet.", Joining.Stop.AlreadyEnrolled().message)
        ThisDevice.kind = "tablet"
        assertEquals("This tablet is already in the fleet.", Joining.Stop.AlreadyEnrolled().message)
    }

    /** Nothing it says calls a tablet a phone: "this phone" stands in no words of the app's, only in its comments. */
    @Test fun noWordsCallThisDeviceAPhone() {
        val said = Regex("\"[^\"]*\\b[Tt]his phone\\b")
        val found = File("src/main/kotlin").walkTopDown().filter { it.extension == "kt" }.flatMap { f ->
            f.readLines().mapIndexedNotNull { i, line ->
                val code = line.trimStart()
                if (code.startsWith("*") || code.startsWith("//") || code.startsWith("/*") || !said.containsMatchIn(code.substringBefore(" // "))) null else "${f.name}:${i + 1}: $code"
            }
        }.toList()
        assertEquals(emptyList<String>(), found)
        assertTrue(File("src/main/kotlin").isDirectory)
    }
}
