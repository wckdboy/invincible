package sh.invincible.bot.core

import java.security.SecureRandom

/*
 * Easy Connect, as `packages/core/src/connect.ts` defines it: a device joins by signing in with Google, GitHub or
 * Cloudflare Access where pairing uses an invite. It makes its own key first, signs the start and the finish of the
 * sign-in with it (`invincible-sso-start/v1`, `invincible-sso-finish/v1`), commits to a verifier at the start and shows
 * it at the finish, and checks the node's proof of its id both times (docs/SECURITY.md, "Easy Connect"). Held to core by
 * the parity vectors' `connect` (ConnectTest), as the Apple app's Core/Connect.swift is.
 */

/** A sign-in method a node may offer (core's SSO_PROVIDERS), in the order every app offers them. */
enum class SsoProvider(val id: String, val title: String) {
    GOOGLE("google", "Google"),
    CLOUDFLARE("cloudflare", "Cloudflare"),
    GITHUB("github", "GitHub"),
    ;

    companion object {
        fun of(id: String): SsoProvider? = entries.firstOrNull { it.id == id }
    }
}

/** Why a provider's answer came back without a ticket (core's SsoCallbackErrorCode): a fixed list, each in plain words. */
enum class SsoCallbackError(val code: String, val words: String) {
    ACCESS_DENIED("access_denied", "That account isn't on this node's Easy Connect list, or the sign-in was declined."),
    EXPIRED("expired", "That sign-in expired before it finished, or Cloudflare Access reused a token from an earlier sign-in: set this path's Access application to 'No duration, expires immediately'. Try again."),
    PROVIDER_ERROR("provider_error", "The sign-in service answered with an error. Try again, or use an invite."),
    NOT_CONFIGURED("not_configured", "That sign-in method isn't on for this node."),
    INVALID_STATE("invalid_state", "That sign-in was already used, or didn't match this device. Start again."),
    ;

    companion object {
        fun of(code: String): SsoCallbackError? = entries.firstOrNull { it.code == code }
    }
}

object Connect {
    const val START_DOMAIN = "invincible-sso-start/v1"
    const val FINISH_DOMAIN = "invincible-sso-finish/v1"
    /** How long a sign-in lasts from its start, and its ticket from the provider's answer (SSO_TX_TTL_MS, SSO_TICKET_TTL_MS). */
    const val TX_TTL_MS = 5 * 60_000L
    const val TICKET_TTL_MS = 90_000L
    /** What a sign-in never grants by itself: these wait for your approval from another device (SSO_APPROVAL_SCOPES). */
    val APPROVAL_SCOPES = listOf("fleet:admin", "vault:write", "brain:write")
    /** Where the node sends an app's sign-in back: `invincible://sso-callback?tx=…&ticket=…&origin=…`. */
    const val RETURN_NATIVE = "native"
    /** Where a browser can't come back to the app: the node's page shows a completion code to paste (`ic2.…`). */
    const val RETURN_CODE = "code"

    private val random = SecureRandom()

    /** What a device signs to start a sign-in (core's SsoStartFields). */
    data class StartFields(
        val provider: SsoProvider,
        val device: String,
        val name: String,
        val returnTo: String,
        val loopbackPort: Int? = null,
        val clientCommitment: String,
        val challenge: String,
        val ts: Long,
    )

    /** The bytes the start is signed over: its fields as core's `canonical` writes them, after the domain (ssoStartSigningInput). */
    fun startSigningInput(f: StartFields): ByteArray {
        val fields = linkedMapOf<String, Json>(
            "provider" to Json.Str(f.provider.id),
            "device" to Json.Str(f.device),
            "name" to Json.Str(f.name),
            "returnTo" to Json.Str(f.returnTo),
            "clientCommitment" to Json.Str(f.clientCommitment),
            "challenge" to Json.Str(f.challenge),
            "ts" to Json.Num(f.ts.toDouble()),
        )
        f.loopbackPort?.let { fields["loopbackPort"] = Json.Num(it.toDouble()) }
        return "$START_DOMAIN\n${Json.Obj(fields).canonical()}".toByteArray(Charsets.UTF_8)
    }

    /** The bytes the finish is signed over (ssoFinishSigningInput): the ticket only by its hash, and the node the start proved. */
    fun finishSigningInput(tx: String, ticketHash: String, device: String, node: String, challenge: String, ts: Long): ByteArray {
        val fields = Json.obj("tx" to tx, "ticketHash" to ticketHash, "device" to device, "node" to node, "challenge" to challenge, "ts" to ts.toDouble())
        return "$FINISH_DOMAIN\n${fields.canonical()}".toByteArray(Charsets.UTF_8)
    }

    /** SHA-256 of the text's UTF-8, in base64url (core's sha256B64u): the verifier's commitment, the ticket's hash. */
    fun sha256(text: String): String = Base64Url.encode(Hash.sha256(text.toByteArray(Charsets.UTF_8)))

    /** A fresh verifier: 32 random bytes in base64url. Only its commitment goes with the start. */
    fun verifier(): String = Base64Url.encode(ByteArray(32).also { random.nextBytes(it) })

    /**
     * core's DeviceName, which the node holds a start's name to: 1 to 64 UTF-16 units, no control characters, line
     * separators or bidirectional overrides. Anything else is dropped, and the rest kept to 64 units, never half a character.
     */
    fun deviceName(text: String): String {
        val out = StringBuilder()
        var at = 0
        while (at < text.length) {
            val point = text.codePointAt(at)
            val size = Character.charCount(point)
            at += size
            if (Js.isControl(point) || point in 0x2028..0x2029 || point in 0x202A..0x202E || point in 0x2066..0x2069) continue
            if (out.length + size > 64) break
            out.appendCodePoint(point)
        }
        return Js.trim(out.toString())
    }

    /** An address in words: its host in full, and its port where it has one ("keep.example.test", "127.0.0.1:7778"). */
    fun place(origin: String): String = origin.substringAfter("://", origin).trimEnd('/')
}

/**
 * An invite link, a Quick Connect link or an app's sign-in callback, read as core's parseConnectLink reads it, the same
 * text giving the same answer (ConnectTest holds it to core's link vectors): http only to loopback (127.0.0.1, localhost,
 * [::1]; never an emulator's 10.0.2.2), no user in an address, no path, no second copy of a parameter.
 *
 * Its hosts are a strict part of what core's URL parser takes (Origins.strict): a host core would first rewrite is
 * refused here, never read otherwise.
 */
sealed interface ConnectLink {
    /** A one-time invite (`gi1.…`) and the node's address the link names (null: the invite's own endpoint). */
    data class Invite(val invite: String, val origin: String?) : ConnectLink

    /** A node's address, to sign in to (and the provider the link chose, if it chose one). It carries no secret. */
    data class Node(val origin: String, val provider: SsoProvider?) : ConnectLink

    /**
     * The node's answer to an app's sign-in: its ticket, or why there is none, and the node's own address (`origin`, as an
     * origin is written; null where it named none), which SignIn takes it only from.
     */
    data class SsoCallback(val tx: String, val ticket: String?, val error: SsoCallbackError?, val origin: String?) : ConnectLink

    /** Whether joining takes it (scanned, pasted, opened): an invite, or a node's address; never an app's callback. */
    val joins: Boolean get() = this !is SsoCallback

    companion object {
        private val BARE_INVITE = Regex("gi1\\.[A-Za-z0-9_-]+")
        private val HTTP = Regex("(?i:(https?))://([^/?#\\\\]+)(/?)(\\?[^#]*)?(#.*)?")
        private val CUSTOM = Regex("([^/?#\\\\]+)(/?)(\\?[^#]*)?(#.*)?")

        fun parse(raw: String): ConnectLink? {
            val trimmed = Js.trim(raw)
            if (trimmed.isEmpty() || trimmed.length > 4096 || Js.hasControl(trimmed)) return null

            // 1. A bare invite.
            if (trimmed.startsWith("gi1.")) return bareInvite(trimmed, null)

            // 2. The app's own scheme.
            if (trimmed.regionMatches(0, "invincible:", 0, 11, ignoreCase = true)) {
                val rest = trimmed.substring(11)
                // A carried invite link (`invincible:https://<origin>/#pair=gi1.…`), and only that.
                if (rest.regionMatches(0, "https://", 0, 8, ignoreCase = true) || rest.regionMatches(0, "http://", 0, 7, ignoreCase = true)) {
                    return http(rest) as? Invite
                }
                // A bare invite after it (`invincible:gi1.…`).
                if (rest.startsWith("gi1.")) return bareInvite(rest, null)
                // `invincible://<host>[/][?query][#fragment]`
                if (!rest.startsWith("//")) return null
                val m = CUSTOM.matchEntire(rest.substring(2)) ?: return null
                val authority = m.groupValues[1]
                if ('@' in authority || ':' in authority) return null
                val host = authority.lowercase()
                val query = m.groups[3]?.value?.let { Form(it.substring(1)) }
                val fragment = m.groups[4]?.value?.let { Form(it.substring(1)) }
                val params = if (query != null && query.count > 0) query else fragment

                when (host) {
                    "sso-callback" -> {
                        params ?: return null
                        val tx = params.one("tx")
                        val ticket = params.one("ticket")
                        val error = params.one("error")
                        val named = params.one("origin")
                        if (tx !is Form.One.Value || tx.value.isEmpty() || ticket is Form.One.Twice || error is Form.One.Twice || named is Form.One.Twice) return null
                        if (!Js.isB64u(tx.value, 32)) return null
                        if ((ticket is Form.One.Value) == (error is Form.One.Value)) return null
                        // The node's own address, written as an origin is; one that isn't an origin refuses the whole answer.
                        val origin = if (named is Form.One.Value) Origins.strict(named.value) ?: return null else null
                        if (ticket is Form.One.Value) {
                            return if (Js.isB64u(ticket.value, 43)) SsoCallback(tx.value, ticket.value, null, origin) else null
                        }
                        val code = SsoCallbackError.of((error as Form.One.Value).value) ?: return null
                        return SsoCallback(tx.value, null, code, origin)
                    }
                    "connect" -> {
                        params ?: return null
                        val named = params.one("origin") as? Form.One.Value ?: return null
                        if (named.value.isEmpty()) return null
                        val origin = Origins.strict(named.value) ?: return null
                        return when (val provider = params.one("provider")) {
                            Form.One.Absent -> Node(origin, null)
                            Form.One.Twice -> null
                            is Form.One.Value -> SsoProvider.of(provider.value)?.let { Node(origin, it) }
                        }
                    }
                    "pair" -> {
                        val found = listOf(query?.one("invite"), query?.one("pair"), fragment?.one("pair"), fragment?.one("invite")).map { it ?: Form.One.Absent }
                        if (found.any { it is Form.One.Twice }) return null
                        val token = found.firstNotNullOfOrNull { (it as? Form.One.Value)?.value }
                        if (token.isNullOrEmpty()) return null
                        val origins = listOf(query?.one("origin"), fragment?.one("origin")).map { it ?: Form.One.Absent }
                        if (origins.any { it is Form.One.Twice }) return null
                        val named = origins.firstNotNullOfOrNull { (it as? Form.One.Value)?.value }
                        val origin = if (named != null) Origins.strict(named) ?: return null else null
                        return bareInvite(token, origin)
                    }
                    else -> return null
                }
            }

            // 3. A web address, or an invite link at one.
            if (trimmed.regionMatches(0, "https://", 0, 8, ignoreCase = true) || trimmed.regionMatches(0, "http://", 0, 7, ignoreCase = true)) return http(trimmed)
            return null
        }

        /** core's parseHttpConnectLink. */
        private fun http(text: String): ConnectLink? {
            val m = HTTP.matchEntire(text) ?: return null
            val origin = Origins.strict(m.groupValues[1] + "://" + m.groupValues[2]) ?: return null
            val query = m.groups[4]?.value?.let { Form(it.substring(1)) }
            val queried = query != null && query.count > 0
            val hash = m.groups[5]?.value?.substring(1)

            if (hash != null) {
                if (hash == "connect") return if (queried) null else Node(origin, null)
                val params = Form(hash)
                when (val pair = params.one("pair")) {
                    Form.One.Twice -> return null
                    is Form.One.Value -> return if (queried) null else bareInvite(pair.value, origin)
                    Form.One.Absent -> {}
                }
                if (hash.startsWith("connect&")) {
                    if (queried) return null
                    when (val provider = params.one("provider")) {
                        Form.One.Twice -> return null
                        is Form.One.Value -> return SsoProvider.of(provider.value)?.let { Node(origin, it) }
                        Form.One.Absent -> {}
                    }
                }
                return null
            }
            if (query != null) {
                if (query.count == 1 && query.names.single() == "pair") {
                    val token = (query.one("pair") as? Form.One.Value)?.value
                    return if (token.isNullOrEmpty()) null else bareInvite(token, origin)
                }
                return null
            }
            return Node(origin, null)
        }

        /** `gi1.` and base64url, an invite that decodes (core's parseBareInvite). */
        private fun bareInvite(token: String, origin: String?): ConnectLink? {
            if (!BARE_INVITE.matches(token)) return null
            return if (runCatching { sh.invincible.bot.core.Invite.decode(token) }.isSuccess) Invite(token, origin) else null
        }
    }
}

/** Addresses as core writes and compares them (connect.ts' parseStrictOrigin and sameOrigin). */
object Origins {
    private val LOOPBACK = setOf("127.0.0.1", "localhost", "::1", "[::1]")
    private val SHAPE = Regex("(?i:(https?))://([^/?#\\\\]+)/?")

    /**
     * An address with nothing after its host and port: https, or http to loopback (core's parseStrictOrigin), written as a
     * URL's origin is (its scheme and host in lower case, a default port left out). Null for anything else, and for a host
     * core's URL parser would first rewrite (an internationalised name, IPv4 in another form, any IPv6 but [::1]).
     */
    fun strict(raw: String): String? {
        val trimmed = Js.trim(raw)
        if (trimmed.isEmpty() || trimmed.length > 256) return null
        var at = 0
        while (at < trimmed.length) {
            val point = trimmed.codePointAt(at)
            if (Js.isControl(point) || Js.isSpace(point) || point == '\\'.code || point == '@'.code || point == '?'.code || point == '#'.code) return null
            at += Character.charCount(point)
        }
        val m = SHAPE.matchEntire(trimmed) ?: return null
        val https = m.groupValues[1].lowercase() == "https"
        val authority = m.groupValues[2]

        val host: String
        var portText: String? = null
        if (authority.startsWith("[")) {
            val close = authority.indexOf(']')
            if (close < 0) return null
            host = authority.substring(0, close + 1).lowercase()
            val after = authority.substring(close + 1)
            if (after.isNotEmpty()) {
                if (!after.startsWith(":")) return null
                portText = after.substring(1)
            }
            // Only the loopback address, as a URL writes it.
            if (host != "[::1]") return null
        } else {
            val colon = authority.indexOf(':')
            val name = if (colon >= 0) authority.substring(0, colon) else authority
            if (colon >= 0) portText = authority.substring(colon + 1)
            host = plainHost(name) ?: return null
        }
        var port: Int? = null
        if (!portText.isNullOrEmpty()) {
            // Digits alone, leading zeros and all, up to 65535.
            if (!portText.all { it in '0'..'9' }) return null
            val digits = portText.trimStart('0')
            if (digits.length > 5) return null
            val number = if (digits.isEmpty()) 0 else digits.toInt()
            if (number > 65535) return null
            port = if (number == (if (https) 443 else 80)) null else number
        }
        if (!https && host !in LOOPBACK) return null
        return (if (https) "https://" else "http://") + host + (port?.let { ":$it" } ?: "")
    }

    /**
     * Whether two addresses are one node's (core's sameOrigin): each read as an origin (case and a default port aside), its
     * host's final dot aside, which names the same host to DNS. Anything that isn't an origin is no one's. A sign-in's
     * answer is taken only where the node's own address in it is the address this phone asked, so a relay at another
     * address, forwarding to your node, can't connect a device to your fleet through itself (docs/SECURITY.md).
     */
    fun same(a: String, b: String): Boolean {
        val one = rootless(a) ?: return false
        return one == rootless(b)
    }

    /** An origin with its host's final dot dropped (`https://keep.example.test.` is `https://keep.example.test`), or null. */
    private fun rootless(raw: String): String? {
        val origin = strict(raw) ?: return null
        val scheme = origin.substringBefore("://")
        var rest = origin.substringAfter("://")
        var port = ""
        if (!rest.endsWith("]")) {
            val colon = rest.lastIndexOf(':')
            if (colon >= 0) {
                port = rest.substring(colon)
                rest = rest.substring(0, colon)
            }
        }
        if (rest.length > 1 && rest.endsWith(".")) rest = rest.dropLast(1)
        return "$scheme://$rest$port"
    }

    /**
     * A host name as a URL keeps it, in lower case: ASCII letters, digits, `-`, `_` and `.`, its first label not empty, none
     * punycode, and IPv4 only as four decimal numbers written plainly. Null for the rest.
     */
    private fun plainHost(name: String): String? {
        if (name.isEmpty() || name.any { it.code > 0x7F }) return null
        val lower = name.lowercase()
        if (!lower.all { it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '_' || it == '.' }) return null
        val labels = lower.split('.').toMutableList()
        val trailingDot = labels.size > 1 && labels.last().isEmpty()
        if (trailingDot) labels.removeAt(labels.size - 1)
        if (labels.first().isEmpty() || labels.any { it.startsWith("xn--") }) return null
        // A URL reads a host whose last label is a number as IPv4: taken only as written plainly.
        val last = labels.last()
        val numeric = (last.isNotEmpty() && last.all { it in '0'..'9' }) || last.startsWith("0x")
        if (numeric) {
            if (trailingDot || labels.size != 4) return null
            if (!labels.all { it.isNotEmpty() && it.length <= 3 && it.all { c -> c in '0'..'9' } && (it == "0" || !it.startsWith("0")) && it.toInt() <= 255 }) return null
        }
        return lower
    }
}

/**
 * A completion code (core's CompletionCode): a sign-in's ticket carried where its browser can't come back to the app,
 * `ic2.<tx>.<ticket>.<address>`, the address it was shown at (an origin as it is written, its UTF-8 in base64url). It is
 * taken only where that is the address this phone asked. An older node's `<tx>.<ticket>` names none ([v] 1), for its
 * taker to refuse in words. Held to the vectors' `connect.codes`.
 */
data class CompletionCode(val v: Int, val tx: String, val ticket: String, val origin: String?) {
    companion object {
        const val PREFIX = "ic2"
        private val V2 = Regex("ic2\\.([A-Za-z0-9_-]{32})\\.([A-Za-z0-9_-]{43})\\.([A-Za-z0-9_-]{1,344})")
        private val V1 = Regex("([A-Za-z0-9_-]{32})\\.([A-Za-z0-9_-]{43})")

        fun parse(raw: String): CompletionCode? {
            val text = Js.trim(raw)
            if (text.length > 512) return null
            val v2 = V2.matchEntire(text)
            if (v2 != null) {
                val origin = shownAt(v2.groupValues[3])
                return if (origin != null) CompletionCode(2, v2.groupValues[1], v2.groupValues[2], origin) else null
            }
            val v1 = V1.matchEntire(text) ?: return null
            return CompletionCode(1, v1.groupValues[1], v1.groupValues[2], null)
        }

        /** The address a code names: exactly an origin as it is written (one way only), else null. */
        private fun shownAt(encoded: String): String? {
            val bytes = Base64Url.decode(encoded) ?: return null
            if (Base64Url.encode(bytes) != encoded) return null
            val text = String(bytes, Charsets.UTF_8)
            return if (Origins.strict(text) == text) text else null
        }
    }
}

/**
 * A query or fragment read as the web's URLSearchParams reads one (application/x-www-form-urlencoded): `&`-separated,
 * `+` a space, percent escapes decoded as UTF-8 bytes (a broken one kept as it is written).
 */
internal class Form(text: String) {
    sealed interface One {
        data object Absent : One
        data object Twice : One
        data class Value(val value: String) : One
    }

    private val pairs: List<Pair<String, String>>
    val count: Int get() = pairs.size
    val names: List<String> get() = pairs.map { it.first }

    init {
        val bytes = Js.utf8(text.removePrefix("?"))
        val out = ArrayList<Pair<String, String>>()
        var start = 0
        for (at in 0..bytes.size) {
            if (at < bytes.size && bytes[at] != '&'.code.toByte()) continue
            if (at > start) {
                val part = bytes.copyOfRange(start, at)
                val equals = part.indexOf('='.code.toByte())
                val name = if (equals >= 0) part.copyOfRange(0, equals) else part
                val value = if (equals >= 0) part.copyOfRange(equals + 1, part.size) else ByteArray(0)
                out += decode(name) to decode(value)
            }
            start = at + 1
        }
        pairs = out
    }

    /** core's singleParam: absent, there twice or more, or its one value. */
    fun one(name: String): One {
        val found = pairs.filter { it.first == name }
        return when (found.size) {
            0 -> One.Absent
            1 -> One.Value(found[0].second)
            else -> One.Twice
        }
    }

    private fun decode(bytes: ByteArray): String {
        val out = java.io.ByteArrayOutputStream(bytes.size)
        var at = 0
        while (at < bytes.size) {
            val byte = bytes[at]
            if (byte == '+'.code.toByte()) {
                out.write(0x20)
            } else if (byte == '%'.code.toByte() && at + 2 < bytes.size && hex(bytes[at + 1]) >= 0 && hex(bytes[at + 2]) >= 0) {
                out.write(hex(bytes[at + 1]) shl 4 or hex(bytes[at + 2]))
                at += 3
                continue
            } else {
                out.write(byte.toInt())
            }
            at += 1
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    private fun hex(byte: Byte): Int = when (val c = byte.toInt().toChar()) {
        in '0'..'9' -> c - '0'
        in 'a'..'f' -> c - 'a' + 10
        in 'A'..'F' -> c - 'A' + 10
        else -> -1
    }
}

/** What JavaScript means by these, so a text reads here as it does in core. */
internal object Js {
    /** String.prototype.trim's white space and line terminators, and `\s`. */
    fun isSpace(point: Int): Boolean = when (point) {
        in 0x09..0x0D, 0x20, 0xA0, 0x1680, in 0x2000..0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF -> true
        else -> false
    }

    /** `\p{Cc}`. */
    fun isControl(point: Int): Boolean = point <= 0x1F || point in 0x7F..0x9F

    fun hasControl(text: String): Boolean = text.any { isControl(it.code) }

    fun trim(text: String): String {
        var start = 0
        var end = text.length
        while (start < end && isSpace(text[start].code)) start++
        while (end > start && isSpace(text[end - 1].code)) end--
        return text.substring(start, end)
    }

    /** Exactly [length] base64url characters (core's TxId, B64u32). */
    fun isB64u(text: String, length: Int): Boolean = text.length == length && text.all { Base64Url.isCharacter(it) }

    /** A string's UTF-8 as a USVString's is written: an unpaired surrogate as U+FFFD (Java's own writes `?`). */
    fun utf8(text: String): ByteArray {
        val out = java.io.ByteArrayOutputStream(text.length)
        var at = 0
        while (at < text.length) {
            val c = text[at]
            if (Character.isHighSurrogate(c) && at + 1 < text.length && Character.isLowSurrogate(text[at + 1])) {
                out.write(text.substring(at, at + 2).toByteArray(Charsets.UTF_8))
                at += 2
                continue
            }
            out.write((if (Character.isSurrogate(c)) "\uFFFD" else c.toString()).toByteArray(Charsets.UTF_8))
            at += 1
        }
        return out.toByteArray()
    }
}
