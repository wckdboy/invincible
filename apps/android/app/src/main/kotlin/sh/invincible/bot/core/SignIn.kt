package sh.invincible.bot.core

import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The node's unauthenticated `/connect/` routes. Nothing about them is signed in a header: the device signs inside the
 * bodies (Connect's signing inputs). Nothing answering throws [SignIn.Stop.Unreachable].
 */
interface ConnectTransport {
    /** The address asked: a sign-in's answer is taken only where the node's own address in it is this one. */
    val origin: String

    suspend fun send(method: String, path: String, body: Json.Obj?, timeoutMs: Int): Pair<Int, ByteArray>
}

/**
 * This phone joining a fleet by signing in (Easy Connect), as the web app (apps/web/src/connect.ts), `inv connect` and the
 * Apple app (Node/SignIn.swift) do it, with an app's return: ask the node what it offers, start a sign-in signed with this
 * phone's key and committed to a verifier, check the node's proof of its id and the page the start names, have you sign
 * in at the provider and confirm on the node's own page (in the phone's browser), then finish it, signed again, for the
 * node the start proved, and check its proof once more. Nothing of the sign-in is kept: a closed app starts again.
 *
 * [debug]: a debuggable build, which also takes the dev node's stand-in providers over plain http to loopback (an emulator
 * reaches its computer's through adb reverse); a release build never does.
 */
class SignIn(
    private val signer: Signer,
    private val transport: ConnectTransport,
    private val debug: Boolean = false,
    private val challenge: () -> String = NodeProof::challenge,
    private val check: NodeProof.Checker = NodeProof.strict,
    private val now: () -> Long = System::currentTimeMillis,
) {
    /** What a node offers (`GET /connect/methods`). An older node, or one that says nothing of sign-in, offers invites alone. */
    data class Methods(val google: Boolean = false, val cloudflare: Boolean = false, val github: Boolean = false) {
        /** The sign-ins on, in the order every app offers them. */
        val offered: List<SsoProvider>
            get() = SsoProvider.entries.filter {
                when (it) {
                    SsoProvider.GOOGLE -> google
                    SsoProvider.CLOUDFLARE -> cloudflare
                    SsoProvider.GITHUB -> github
                }
            }
    }

    /** A sign-in under way: where you sign in, and what its finish needs. The verifier never leaves this phone until then. */
    data class Started(val tx: String, val authorize: String, val node: String, val verifier: String, val provider: SsoProvider, val returnTo: String)

    /** What waits for your approval from another device, and the code it shows beside it (core's SsoAwaitingApproval). */
    data class Awaiting(val scopes: List<String>, val code: String, val expiresAt: Long)

    /** The node's answer to a finish that holds (core's SsoFinishResponse). */
    data class Finished(
        val device: String,
        val name: String,
        val scopes: List<String>,
        val awaiting: Awaiting?,
        val fleet: String,
        val fleetName: String?,
        val node: String,
        val nodeName: String,
    )

    /** Why a sign-in stopped, in words for this phone's screen. */
    sealed class Stop(message: String) : Exception(message) {
        /** The node, or this app, said no: what it said, in plain words. */
        class Refused(why: String) : Stop(why)
        /** This phone's key is in the fleet already: a sign-in can't enrol it again. */
        class AlreadyEnrolled : Stop("This ${ThisDevice.kind}'s key is already in your fleet.")
        /** The node's proof of which node it is didn't hold: nothing more is asked of it. */
        class Unproven : Stop("Your node's proof of which node it is didn't hold. Stopping here, to be safe.")
        /** The provider's answer came back without a ticket (the node's fixed list of reasons). */
        class Callback(val error: SsoCallbackError) : Stop(error.words)
        /** No answer. Nothing was granted. */
        class Unreachable(why: String) : Stop(why)
    }

    /** Starts a sign-in with [provider], for this phone by [name], returning to the app ([returnTo]: or by a code). */
    suspend fun start(provider: SsoProvider, name: String, returnTo: String = Connect.RETURN_NATIVE): Started {
        require(returnTo == Connect.RETURN_NATIVE || returnTo == Connect.RETURN_CODE)
        val verifier = Connect.verifier()
        val challenge = challenge()
        val fields = Connect.StartFields(provider, signer.device, name, returnTo, null, Connect.sha256(verifier), challenge, now())
        val sig = Base64Url.encode(signer.sign(Connect.startSigningInput(fields)))
        val body = Json.obj(
            "provider" to provider.id, "device" to fields.device, "name" to name, "returnTo" to returnTo,
            "clientCommitment" to fields.clientCommitment, "challenge" to challenge, "ts" to fields.ts, "sig" to sig,
        )
        val (status, data) = transport.send("POST", "/connect/sso/start", body, 12_000)
        if (status != 200) throw stop(status, data, "start")
        val answer = runCatching { Json.parse(String(data, Charsets.UTF_8)) }.getOrNull()
        val tx = answer["tx"].string
        val authorize = answer["authorizeUrl"].string
        val node = answer["node"].string
        val proof = answer["proof"].string
        if (tx == null || authorize == null || node == null || proof == null) throw Stop.Refused(UNREADABLE)
        // The node that started it proves which node it is, or nothing of its answer is taken.
        if (!NodeProof.isNode(node) || !check.verify(node, challenge, proof)) throw Stop.Unproven()
        if (!Js.isB64u(tx, 32)) throw Stop.Refused(UNREADABLE)
        // The page you'd sign in on, before you sign in anywhere: where the address asked would put it, and one a browser
        // reads as this check does.
        pageProblem(provider, authorize, transport.origin, debug)?.let { throw it }
        if (!mayOpen(authorize)) throw Stop.Refused(UNREADABLE)
        return Started(tx, authorize, node, verifier, provider, returnTo)
    }

    /**
     * Finishes [started] with the node's answer (`invincible://sso-callback?tx=…&ticket=…&origin=…`): only where it came back
     * from the address this phone asked, signed for the node the start proved, with the verifier, and taken only if that
     * same node proves itself again.
     */
    suspend fun finish(started: Started, callback: String): Finished {
        val answer = ConnectLink.parse(callback) as? ConnectLink.SsoCallback
        if (answer == null || answer.tx != started.tx) throw Stop.Refused("The sign-in came back for another sign-in than this one. Start again.")
        // The node's own address, which its page wrote and your browser had from the node itself: a relay at the address
        // this phone asked, forwarding to your node, can't rewrite it (docs/SECURITY.md, "a relay"). Nothing is sent on
        // unless it is that address, and never for an answer that names none.
        val asked = Connect.place(transport.origin)
        val origin = answer.origin
            ?: throw Stop.Refused("Your node's answer didn't say which address it came from, so this app can't tell it came from $asked. Nothing was connected. Update your node, or use an invite.")
        if (!Origins.same(origin, transport.origin)) {
            // (Never the address the answer named: whoever answers at the address asked picks that one, and could name a
            // lookalike to send you to.)
            throw Stop.Refused("This sign-in's answer named another address than the one this app asked, $asked. $PASSING")
        }
        answer.error?.let { throw Stop.Callback(it) }
        val ticket = answer.ticket ?: throw Stop.Callback(SsoCallbackError.INVALID_STATE)
        return redeem(started, ticket)
    }

    /**
     * Finishes [started] with a completion code you pasted (`ic2.<tx>.<ticket>.<address>`, the node's page's, where the
     * browser couldn't come back to the app): only where the address it names is the one this phone asked, as `inv
     * connect --manual` takes one. An older node's two-part code names none, and is refused saying to update the node.
     */
    suspend fun finishWithCode(started: Started, pasted: String): Finished {
        val asked = Connect.place(transport.origin)
        val code = CompletionCode.parse(pasted)
            ?: throw Stop.Refused("That isn't a completion code. Paste the whole code your node's page showed after you signed in.")
        if (code.v == 1 || code.origin == null) {
            throw Stop.Refused("That completion code doesn't say which address showed it, so this app can't tell it came from $asked: your node is older than this app. Nothing was connected. Update your node, or use an invite.")
        }
        // (Never the address the code named, in the words: whoever answers at the address asked could name a lookalike.)
        if (!Origins.same(code.origin, transport.origin)) {
            throw Stop.Refused("That completion code was shown at another address than the one this app asked, $asked. $PASSING")
        }
        if (code.tx != started.tx) throw Stop.Refused("That completion code is for another sign-in than this one. Start again.")
        return redeem(started, code.ticket)
    }

    private suspend fun redeem(started: Started, ticket: String): Finished {
        val challenge = challenge()
        val ts = now()
        val sig = Base64Url.encode(signer.sign(Connect.finishSigningInput(started.tx, Connect.sha256(ticket), signer.device, started.node, challenge, ts)))
        val body = Json.obj(
            "tx" to started.tx, "ticket" to ticket, "device" to signer.device, "clientVerifier" to started.verifier,
            "challenge" to challenge, "ts" to ts, "sig" to sig,
        )
        val (status, data) = transport.send("POST", "/connect/sso/finish", body, 12_000)
        if (status != 200) throw stop(status, data, "finish")
        val said = runCatching { Json.parse(String(data, Charsets.UTF_8)) }.getOrNull()
        val node = said["node"].string
        val proof = said["proof"].string
        val device = said["device"].string
        val fleet = said["fleet"].string
        val nodeName = said["nodeName"].string
        val name = said["name"].string
        if (node == null || proof == null || device == null || fleet == null || nodeName == null || name == null) throw Stop.Refused(UNREADABLE)
        // The node that finishes is the one that started, proving it again: else nothing of its answer is taken.
        if (node != started.node || !check.verify(node, challenge, proof)) throw Stop.Unproven()
        if (device != signer.device) throw Stop.Refused("Your node enrolled another device than this one. Stopping here, to be safe.")
        val waiting = said["awaiting"]
        val awaiting = if (waiting is Json.Obj) {
            Awaiting(waiting["scopes"].list.mapNotNull { it.string }, waiting["code"].string ?: throw Stop.Refused(UNREADABLE), waiting["expiresAt"].long ?: 0L)
        } else {
            null
        }
        return Finished(device, name, said["scopes"].list.mapNotNull { it.string }, awaiting, fleet, said["fleetName"].string, node, nodeName)
    }

    companion object {
        private const val UNREADABLE = "Your node's answer to the sign-in wasn't one this app can read. Update it, or use an invite."
        private const val PASSING = "Something there may be passing your node's answers on, so nothing was connected. Use the address you know is your node's own."

        /** Where Google's and GitHub's own sign-in pages are (core's SSO_SIGN_IN_ORIGINS). */
        val PROVIDER_PAGES = mapOf(SsoProvider.GOOGLE to "https://accounts.google.com", SsoProvider.GITHUB to "https://github.com")

        /** What the node at [transport]'s address offers, within 3.5 s (the web's wait): invites alone where it answers
         * without saying (an older node), null where nothing answers. */
        suspend fun methods(transport: ConnectTransport): Methods? {
            val (status, body) = try {
                transport.send("GET", "/connect/methods", null, 3_500)
            } catch (_: Stop) {
                return null
            }
            if (status != 200) return Methods()
            val said = runCatching { Json.parse(String(body, Charsets.UTF_8)) }.getOrNull()
            // (Anything but a true is off, as the web reads it.)
            fun on(key: String) = said[key] == Json.Bool(true)
            return Methods(on("google"), on("cloudflare"), on("github"))
        }

        /**
         * A sign-in's page as it may be opened: https to a host, or plain http only to this phone (a node under test, the
         * dev node's stand-in GitHub); nothing with a user in its address, a backslash, white space or a character outside
         * ASCII, which a browser could read as another host than this check does.
         */
        fun mayOpen(url: String): Boolean {
            if (url.length > 4096 || url.any { it.code <= 0x20 || it.code >= 0x7F || it == '\\' }) return false
            return originOf(url) != null
        }

        /** A URL's origin as core's `new URL(…).origin` writes it, for what mayOpen takes; null for anything else. */
        private fun originOf(url: String): String? {
            val m = Regex("(?i:(https?))://([^/?#\\\\]+)([/?#].*)?").matchEntire(url) ?: return null
            if ('@' in m.groupValues[2]) return null
            return Origins.strict(m.groupValues[1] + "://" + m.groupValues[2])
        }

        /**
         * Whether the page a start named is where the address this phone asked would put it, checked before you sign in
         * anywhere (core's signInPageProblem): Google's and GitHub's on the provider's own host, returning to the address
         * asked; Cloudflare's at the address asked. A relay passing your node's answers on, or another name for your node, is
         * refused here, before a provider's sign-in, and can't choose the page you sign in on. It adds to the finish's check
         * of the answer's own address, never replaces it, and names the address asked, never one the page named.
         */
        fun pageProblem(provider: SsoProvider, authorize: String, asked: String, debug: Boolean): Stop? {
            val place = Connect.place(asked)
            if (provider == SsoProvider.CLOUDFLARE) {
                val page = originOf(authorize)
                return if (page != null && Origins.same(page, asked)) null
                else Stop.Refused("This sign-in's page is at another address than the one this app asked, $place. $PASSING")
            }
            if (!providersOwn(provider, authorize, debug)) {
                return Stop.Refused("This sign-in's page isn't ${provider.title}'s own. Something at $place may be passing your node's answers on, so nothing was connected. Use the address you know is your node's own.")
            }
            val query = authorize.substringBefore('#').substringAfter('?', "")
            val back = Form(query).one("redirect_uri")
            val at = (back as? Form.One.Value)?.value?.let(::originOf)
            return if (at != null && Origins.same(at, asked)) null
            else Stop.Refused("This sign-in would come back to another address than the one this app asked, $place. $PASSING")
        }

        /** The provider's own page: https on its own host. A debug build also takes plain http to loopback, the dev node's stand-ins. */
        private fun providersOwn(provider: SsoProvider, url: String, debug: Boolean): Boolean {
            val page = originOf(url) ?: return false
            if (Origins.same(page, PROVIDER_PAGES.getValue(provider))) return true
            return debug && page.startsWith("http://")
        }

        /** What the node's refusal means, in plain words: its own where they are plain already. */
        fun stop(status: Int, data: ByteArray, step: String): Stop {
            val said = runCatching { Json.parse(String(data, Charsets.UTF_8))["error"].string }.getOrNull() ?: ""
            return when {
                status == 409 && "already enrolled" in said -> Stop.AlreadyEnrolled()
                status == 401 && "clock skew" in said -> Stop.Refused("This ${ThisDevice.kind}'s clock is more than a minute from your node's. Set its time to set itself, then try again.")
                status == 401 && step == "finish" -> Stop.Refused("Your node couldn't finish this sign-in: it expired, or didn't match. Start again.")
                status == 401 -> Stop.Refused("Your node didn't take this ${ThisDevice.kind}'s signature. Try again.")
                status == 403 && "not enabled" in said -> Stop.Refused(SsoCallbackError.NOT_CONFIGURED.words)
                status == 429 -> Stop.Refused("Too many sign-ins from here just now. Wait a minute, then try again.")
                status == 503 && "public origin" in said -> Stop.Refused("Your node has no public address for sign-in yet. Set one in Fleet → Easy Connect, or use an invite.")
                status in listOf(502, 503, 504) -> Stop.Unreachable("Invincible's node isn't answering ($status). It may be restarting.")
                else -> Stop.Refused(said.ifEmpty { "Your node answered $status." })
            }
        }
    }
}

/** The `/connect/` routes over HTTP at the node's address, as pairing's are (HttpPairTransport): never waiting forever. */
class HttpConnectTransport(override val origin: String) : ConnectTransport {
    override suspend fun send(method: String, path: String, body: Json.Obj?, timeoutMs: Int): Pair<Int, ByteArray> = withContext(Dispatchers.IO) {
        val host = Connect.place(origin)
        try {
            val c = URL(origin.trimEnd('/') + path).openConnection() as HttpURLConnection
            try {
                c.requestMethod = method
                c.instanceFollowRedirects = false
                c.useCaches = false
                c.connectTimeout = timeoutMs
                c.readTimeout = timeoutMs
                if (body != null) {
                    val bytes = body.text().toByteArray(Charsets.UTF_8)
                    c.doOutput = true
                    c.setRequestProperty("content-type", "application/json")
                    c.setFixedLengthStreamingMode(bytes.size)
                    c.outputStream.use { it.write(bytes) }
                }
                val status = c.responseCode
                val data = (if (status in 200..299) c.inputStream else c.errorStream)?.use { it.readBytes() } ?: ByteArray(0)
                // `tailscale serve` answering for a node that's away: the node isn't refusing.
                if (status in listOf(502, 503, 504) && c.getHeaderField("content-type")?.contains("application/json") != true) {
                    throw SignIn.Stop.Unreachable("Invincible's node isn't answering ($status). It may be restarting.")
                }
                status to data
            } finally {
                c.disconnect()
            }
        } catch (e: IOException) {
            throw SignIn.Stop.Unreachable(if (e is SocketTimeoutException) "No answer from $host within ${timeoutMs / 1000} s." else "Can't reach $host.")
        }
    }
}
