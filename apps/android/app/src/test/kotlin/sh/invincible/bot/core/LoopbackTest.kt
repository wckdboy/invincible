package sh.invincible.bot.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory

/**
 * Where this phone may join over plain HTTP: itself alone, and in a debug build the computer an emulator runs on
 * (10.0.2.2). Off an emulator 10.0.2.2 is an ordinary private LAN address, so a release build that took it for loopback
 * would pair over cleartext with whatever host on the network holds it (the Easy Connect security review, 29 November
 * 2026). Held twice: the join's own rule (Joining.loopback), and the network security configs that let the HTTP through
 * (the main one every build has, and the debug one that replaces it in a debug build).
 */
class LoopbackTest {
    @Test fun aReleaseBuildRefusesTheEmulatorsHostAndKeepsLoopback() {
        assertFalse(Joining.loopback("http://10.0.2.2:7400", debug = false))
        assertFalse(Joining.loopback("http://10.0.2.2", debug = false))
        for (origin in listOf("http://127.0.0.1:7400", "http://localhost:7400", "http://[::1]:7400")) assertTrue(origin, Joining.loopback(origin, debug = false))
    }

    @Test fun aDebugBuildStillReachesTheEmulatorsHost() {
        assertTrue(Joining.loopback("http://10.0.2.2:7400", debug = true))
        assertTrue(Joining.loopback("http://127.0.0.1:7400", debug = true))
    }

    @Test fun noOtherAddressIsLoopbackInEitherBuild() {
        for (debug in listOf(false, true)) {
            for (origin in listOf("http://192.0.2.10:7400", "http://10.0.2.3:7400", "http://node.example.test", "http://10.0.2.2.example.test", "not a url")) {
                assertFalse("$origin, debug $debug", Joining.loopback(origin, debug))
            }
        }
    }

    /** The domains a network security config lets plain HTTP reach. */
    private fun cleartext(path: String): Set<String> {
        val doc = DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(File(path))
        val base = doc.getElementsByTagName("base-config").item(0)?.attributes?.getNamedItem("cleartextTrafficPermitted")?.nodeValue
        assertEquals("$path: no plain HTTP but where it names", "false", base)
        val configs = doc.getElementsByTagName("domain-config")
        return (0 until configs.length).map { configs.item(it) }
            .filter { it.attributes.getNamedItem("cleartextTrafficPermitted")?.nodeValue == "true" }
            .flatMap { config -> (0 until config.childNodes.length).map { config.childNodes.item(it) }.filter { it.nodeName == "domain" }.map { it.textContent.trim() } }
            .toSet()
    }

    @Test fun theReleaseConfigLetsPlainHttpReachLoopbackAlone() {
        assertEquals(setOf("127.0.0.1", "localhost"), cleartext("src/main/res/xml/network_security.xml"))
    }

    @Test fun theDebugConfigAddsTheEmulatorsHost() {
        assertEquals(setOf("127.0.0.1", "localhost", "10.0.2.2"), cleartext("src/debug/res/xml/network_security.xml"))
    }
}
