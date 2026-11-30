package sh.invincible.bot.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import sh.invincible.bot.core.Connect
import sh.invincible.bot.core.ConnectLink
import sh.invincible.bot.core.ConnectTransport
import sh.invincible.bot.core.HttpConnectTransport
import sh.invincible.bot.core.HttpPairTransport
import sh.invincible.bot.core.Invite
import sh.invincible.bot.core.Joining
import sh.invincible.bot.core.NodeClient
import sh.invincible.bot.core.NodeError
import sh.invincible.bot.core.NodeProof
import sh.invincible.bot.core.Origins
import sh.invincible.bot.core.PairTransport
import sh.invincible.bot.core.SignIn
import sh.invincible.bot.core.Signer
import sh.invincible.bot.core.SsoProvider
import sh.invincible.bot.core.ThisDevice
import sh.invincible.bot.core.get
import sh.invincible.bot.core.string

/**
 * Joining this phone, step by step for its one screen (ui/JoinScreen.kt), as the Apple app's PairingModel goes: pairing
 * with an invite (the PWA's pairing page), or, where the field names a node that offers it, signing in (Easy Connect,
 * core/SignIn.kt: the web's connect page, `inv connect`). It lives as long as the app does (AppModel), so the browser's
 * answer finds the sign-in it belongs to; nothing of a sign-in is written down, so an app closed meanwhile starts again.
 *
 * [debug]: a debuggable build (an emulator's computer, 10.0.2.2, is loopback there alone: Joining.loopback; the dev
 * node's stand-in providers are taken). [open] hands a sign-in's page to the phone's browser (false: nothing could).
 * [keep] writes a pairing down without opening the app on it; [paired] opens the app on it.
 */
class JoinModel(
    private val debug: Boolean,
    defaultName: String,
    private val key: () -> Signer,
    private val open: (String) -> Boolean,
    private val keep: (PairedNode) -> Unit,
    private val paired: (PairedNode) -> Unit,
    private val connect: (String) -> ConnectTransport = ::HttpConnectTransport,
    private val pair: (String) -> PairTransport = ::HttpPairTransport,
    private val whoami: suspend (String, Signer, String) -> sh.invincible.bot.core.Json = { origin, signer, challenge -> NodeClient(origin, signer).provenWhoami(challenge) },
    private val forgetKey: () -> Unit = {},
    private val pause: suspend (Long) -> Unit = { delay(it) },
    private val signInWith: (Signer, ConnectTransport, Boolean) -> SignIn = { signer, transport, debug -> SignIn(signer, transport, debug) },
) {
    /** Where joining is. */
    sealed interface Stage {
        /** Paste a link (or your node's address), name this phone, go on. */
        data object Entering : Stage
        /** An invite being asked. */
        data object Asking : Stage
        /** Asked: the code to compare, and whether the node has stopped answering meanwhile. */
        data class Waiting(val code: String, val retrying: Boolean = false) : Stage
        /**
         * Signing in with [provider]: starting, then the page open in the browser until its answer comes back ([finishing]
         * then). [byCode]: the browser couldn't come back, so its page shows a code to paste here.
         */
        data class SigningIn(val provider: SsoProvider, val byCode: Boolean = false, val opened: Boolean = false, val finishing: Boolean = false) : Stage
        data object Approved : Stage
        /** Signed in for everyday use; what runs the fleet waits for another device's approval, by this code. */
        data class SignedIn(val code: String) : Stage
        /** This phone's key is known to the fleet, but the node won't take it. */
        data object RefusedKey : Stage
    }

    /** What the field holds: an invite (and the node it names, if it names one), or a node's address to sign in to. */
    sealed interface Target {
        data class Invite(val origin: String?) : Target
        data class Node(val origin: String, val provider: SsoProvider?) : Target
    }

    /** What a node said it offers, at the address asked (null [methods]: nothing answered there). */
    data class Offer(val origin: String, val methods: SignIn.Methods?)

    data class State(
        val link: String = "",
        val name: String,
        val stage: Stage = Stage.Entering,
        /** Something said under the form that doesn't end joining: no answer, or a refusal worth trying again after. */
        val problem: String? = null,
        val offer: Offer? = null,
        /** The address being asked what it offers. */
        val looking: String? = null,
        /** The provider a Quick Connect link chose, offered first. */
        val chosen: SsoProvider? = null,
        /** What a link opened in the app (or a code scanned) put in the field: its node is asked nothing until you go on. */
        val held: String? = null,
        /** A completion code pasted, where the browser couldn't come back. */
        val code: String = "",
    )

    private val _state = MutableStateFlow(State(name = defaultName.take(64)))
    val state: StateFlow<State> = _state.asStateFlow()

    /** The sign-in under way, which only the browser's answer (or a code) finishes. Never written down. */
    private var started: Pair<SignIn.Started, String>? = null
    /** Signed in, with the rest waiting: this pairing, kept already, taken into the app once you go on. */
    private var signedIn: PairedNode? = null
    /**
     * The last answer the browser gave. Where it started the app (Invincible closed meanwhile), Android hands it again each
     * time the activity is made again (a turn of the phone): it must never end a sign-in started since.
     */
    private var answered: String? = null

    /** What the field holds now. */
    fun target(state: State = _state.value): Target? = target(state.link, debug)

    /** What's wrong with what the field holds, where it names no node and isn't an invite, in words (null: nothing said). */
    fun unsaid(state: State = _state.value): String? = if (target(state) == null) unsaid(state.link, debug) else null

    /** Whether the field holds a node a link put there, not yet asked: Continue asks it ([lookUp]). */
    fun waitsForYou(state: State = _state.value): Boolean = target(state) is Target.Node && state.held != null && state.held == state.link

    /**
     * The sign-ins the node in the field offers, the one its link chose first; none while the field holds an invite, which is
     * its own way in, or a node not asked yet.
     */
    fun offered(state: State = _state.value): List<SsoProvider> {
        val node = target(state) as? Target.Node ?: return emptyList()
        val methods = state.offer?.takeIf { it.origin == node.origin }?.methods ?: return emptyList()
        val all = methods.offered
        val chosen = state.chosen?.takeIf { it in all } ?: return all
        return listOf(chosen) + (all - chosen)
    }

    /** Typed in the field: the node it names is asked once the field rests ([toAsk]). */
    fun edit(text: String) = _state.update { it.copy(link = text, problem = null) }

    fun rename(text: String) = _state.update { it.copy(name = text.take(64)) }

    fun editCode(text: String) = _state.update { it.copy(code = text, problem = null) }

    /**
     * A link handed over (opened in the app, or a code scanned: the camera's seam is here, a scanned string taken as an
     * opened link is): an invite or a Quick Connect link put in the field as core reads it (an invite as its link, a node as
     * its address, the provider it chose remembered); anything else as it is. Its node is asked nothing until you go on
     * ([lookUp]): a link can name any address. Only while you're entering: a sign-in under way is left alone.
     */
    fun take(text: String) {
        if (_state.value.stage != Stage.Entering) return
        val (link, chosen) = when (val parsed = ConnectLink.parse(text)) {
            is ConnectLink.Invite -> (parsed.origin?.let { "$it/#pair=${parsed.invite}" } ?: parsed.invite) to null
            is ConnectLink.Node -> parsed.origin to parsed.provider
            else -> text to null
        }
        _state.update { it.copy(link = link, chosen = chosen, held = link, problem = null) }
    }

    /** You went on: the node the field names is asked what it offers. */
    fun lookUp() = _state.update { it.copy(held = null) }

    /**
     * The address to ask what it offers: a node the field names that you typed, pasted or went on to, not answered yet
     * (the screen asks it once the field rests on it). Never one a link put there until you go on, and never for an invite.
     */
    fun toAsk(state: State = _state.value): String? {
        if (state.stage != Stage.Entering || waitsForYou(state)) return null
        val node = target(state) as? Target.Node ?: return null
        return node.origin.takeIf { state.offer?.origin != it }
    }

    /** Asks [origin] what it offers (the screen calls it once the field rests on it: [toAsk]). */
    suspend fun look(origin: String) {
        _state.update { it.copy(looking = origin) }
        val methods = SignIn.methods(connect(origin))
        _state.update { if (it.looking == origin) it.copy(offer = Offer(origin, methods), looking = null) else it }
    }

    /**
     * Signs in with [provider] at the node in the field: started (signed, its node proven, its page checked where the
     * address asked would put it), then the page handed to the browser, whose answer comes back to [answer]. [byCode]: the
     * browser couldn't come back, so the node's page shows a code to paste instead ([finishWithCode]).
     */
    suspend fun signIn(provider: SsoProvider, byCode: Boolean = false) {
        val now = _state.value
        val origin = now.offer?.origin
        val again = (now.stage as? Stage.SigningIn)?.let { it.provider == provider && byCode && !it.byCode } == true
        if (origin == null || provider !in offered(now) || !(now.stage == Stage.Entering || again)) return
        val named = Connect.deviceName(now.name)
        val name = named.ifEmpty { Connect.deviceName(DEFAULT_NAME) }
        started = null
        _state.update { it.copy(stage = Stage.SigningIn(provider, byCode), problem = null, code = "") }
        try {
            val signer = withContext(Dispatchers.Default) { key() }
            val signIn = signInWith(signer, connect(origin), debug)
            val begun = signIn.start(provider, name, if (byCode) Connect.RETURN_CODE else Connect.RETURN_NATIVE)
            // (Nothing is opened before the start's node proved itself and its page is where the address asked puts it.)
            started = begun to origin
            if (!open(begun.authorize)) {
                started = null
                return stop("No browser on this ${ThisDevice.kind} could open the sign-in. Install or turn on a browser, or use an invite.")
            }
            _state.update { it.copy(stage = Stage.SigningIn(provider, byCode, opened = true)) }
        } catch (e: SignIn.Stop.AlreadyEnrolled) {
            _state.update { it.copy(stage = Stage.RefusedKey) }
        } catch (e: SignIn.Stop) {
            stop(e.message ?: "The sign-in stopped.")
        }
    }

    /**
     * The browser came back with the node's answer (`invincible://sso-callback?…`): taken only for the sign-in under way,
     * and only where it came from the address asked (SignIn.finish), and once. An answer with no sign-in under way (one
     * started before the app last closed) finishes nothing.
     */
    suspend fun answer(link: String) {
        // (The same answer come again, with the activity made again, changes nothing.)
        if (link == answered) return
        answered = link
        val (begun, origin) = started ?: run {
            if (_state.value.stage == Stage.Entering) {
                _state.update { it.copy(problem = "That sign-in was started before Invincible last closed, so this ${ThisDevice.kind} can't finish it. Start again.") }
            }
            return
        }
        val stage = _state.value.stage as? Stage.SigningIn ?: return
        if (stage.finishing) return
        _state.update { it.copy(stage = stage.copy(finishing = true)) }
        finished(origin) { signInWith(it, connect(origin), debug).finish(begun, link) }
    }

    /** A completion code pasted (where the browser couldn't come back): taken only where its address is the one asked. */
    suspend fun finishWithCode() {
        val (begun, origin) = started ?: return
        val stage = _state.value.stage as? Stage.SigningIn ?: return
        if (!stage.byCode || stage.finishing) return
        val code = _state.value.code
        _state.update { it.copy(stage = stage.copy(finishing = true), problem = null) }
        finished(origin, retry = stage) { signInWith(it, connect(origin), debug).finishWithCode(begun, code) }
    }

    /** A finish, and where it leaves joining. [retry]: a code's stage, kept where the code was refused, to paste another. */
    private suspend fun finished(origin: String, retry: Stage.SigningIn? = null, finish: suspend (Signer) -> SignIn.Finished) {
        try {
            val signer = withContext(Dispatchers.Default) { key() }
            val done = finish(signer)
            started = null
            // Paired as a pairing leaves it: the node's id as it proved it at the start and again at the finish.
            val node = PairedNode(origin, signer.device, done.name, done.fleet, done.nodeName, done.fleetName, done.node)
            val awaiting = done.awaiting
            if (awaiting != null) {
                // Kept now, so an app closed on the code comes back paired.
                keep(node)
                signedIn = node
                _state.update { State(name = it.name, stage = Stage.SignedIn(awaiting.code)) }
            } else {
                _state.update { State(name = it.name, stage = Stage.Approved) }
                pause(700)
                paired(node)
                _state.update { State(name = it.name) }
            }
        } catch (e: SignIn.Stop.AlreadyEnrolled) {
            started = null
            _state.update { it.copy(stage = Stage.RefusedKey) }
        } catch (e: SignIn.Stop) {
            // (A code refused can be pasted again, or the sign-in cancelled; anything else ends this sign-in.)
            if (retry != null && e is SignIn.Stop.Refused && started != null) {
                _state.update { it.copy(stage = retry, problem = e.message) }
            } else {
                started = null
                stop(e.message ?: "The sign-in stopped.")
            }
        }
    }

    private fun stop(why: String) = _state.update { it.copy(stage = Stage.Entering, problem = why, code = "") }

    /** The sign-in or the ask under way given up: back to the field as it was. */
    fun cancel() {
        started = null
        _state.update { it.copy(stage = Stage.Entering, code = "") }
    }

    /** Into the app, once signed in with the rest waiting: the pairing was kept as the sign-in finished. */
    fun carryOn() {
        val node = signedIn ?: return
        signedIn = null
        paired(node)
        // (Left as a new one's: a phone that forgets its node later comes back to an empty form.)
        _state.update { State(name = it.name) }
    }

    fun restart() {
        started = null
        _state.update { State(name = it.name) }
    }

    /** The key the fleet knows but won't take: forgotten, so a fresh invite (or sign-in) makes a new device. */
    fun forget() {
        runCatching(forgetKey)
        restart()
    }

    /** Asks to join with the invite in the field: the code to compare, then your approval on the node. */
    suspend fun ask() {
        val now = _state.value
        if (now.stage != Stage.Entering || now.link.isBlank() || target(now) !is Target.Invite) return
        _state.update { it.copy(stage = Stage.Asking, problem = null) }
        val name = now.name.trim().ifEmpty { DEFAULT_NAME }
        try {
            val node = joined(now.link, name)
            _state.update { it.copy(stage = Stage.Approved) }
            pause(700)
            paired(node)
            _state.update { State(name = it.name) }
        } catch (e: Joining.Stop.AlreadyEnrolled) {
            _state.update { it.copy(stage = Stage.RefusedKey) }
        } catch (e: Invite.Refused) {
            stop(e.message ?: "That isn't an Invincible invite.")
        } catch (e: Joining.Stop) {
            stop(e.message ?: "Joining stopped.")
        } catch (e: NodeError) {
            stop(e.message ?: "The node couldn't be asked.")
        }
    }

    /** The whole join: the invite read, this phone's key, the ask (or the ask it made before), your approval, then who it is. */
    private suspend fun joined(link: String, name: String): PairedNode {
        val invite = Invite.decode(link)
        if (invite.k != "client") throw Invite.Refused("That invite is for a node, not a phone: on your node, run invincible invite --client.")
        val origin = Joining.origin(link, invite) ?: throw Invite.Refused(
            if (Joining.holdsUser(link.trim())) "That link's address has a name and an @ before its host, so it would go somewhere other than it shows. Ask for a fresh invite."
            else "That invite gives no address this ${ThisDevice.kind} can reach.",
        )
        if (origin.startsWith("http://") && !Joining.loopback(origin, debug)) {
            throw Invite.Refused("This ${ThisDevice.kind} joins over HTTPS: open the invite as the https:// link your node gave (its tailscale serve address) rather than the bare invite.")
        }
        val key = withContext(Dispatchers.Default) { key() }
        val joining = Joining(invite, key.device, pair(origin))
        // Asked before (the app closed while it waited)? The status proof tells: approved, still pending, or never asked.
        val asked = try {
            joining.approved()
        } catch (_: Joining.Stop) {
            null
        }
        if (asked == null) {
            try {
                joining.ask(name)
            } catch (_: Joining.Stop.AlreadyUsed) {
                // (Approved while away, or not: waiting tells.)
            } catch (e: Joining.Stop.AlreadyEnrolled) {
                // Enrolled already: if the node answers this phone's signature, it's paired.
                if (runCatching { whoami(origin, key, NodeProof.challenge()) }.isFailure) throw e
            }
        }
        if (asked != true) {
            _state.update { it.copy(stage = Stage.Waiting(joining.code)) }
            joining.approval(onRetry = { retrying -> _state.update { s -> if (s.stage is Stage.Waiting) s.copy(stage = Stage.Waiting(joining.code, retrying)) else s } })
        }
        // Approved: what the node says this phone is, and which node it is, proven: pinned from the pairing, and named in
        // what this phone signs from then on (the slice 8 note's item 11). A node from before proves nothing: pinned at the
        // first proof it gives.
        val challenge = NodeProof.challenge()
        val who = whoami(origin, key, challenge)
        val proven = withContext(Dispatchers.Default) { NodeProof.judge(null, who, challenge) }
        if (proven == NodeProof.Proven.Failed) throw Joining.Stop.Ended("The node's proof of which node it is didn't hold: this ${ThisDevice.kind} isn't paired with it.")
        return PairedNode(origin, key.device, name, invite.f, who["nodeName"].string, who["fleetName"].string, (proven as? NodeProof.Proven.Pin)?.node)
    }

    companion object {
        const val DEFAULT_NAME = "Invincible app on Android"

        /**
         * What [text] names: an invite as pairing reads one (any link carrying `#pair=`, or a bare one), else a link core
         * reads (Quick Connect, an invite at `invincible://pair`), else an address typed alone (`keep.example.test`, https).
         * A node's address is https, or plain http to this phone (and, in a [debug] build, an emulator's computer: Joining.loopback).
         */
        fun target(text: String, debug: Boolean): Target? {
            val trimmed = text.trim()
            if (trimmed.isEmpty()) return null
            runCatching { Invite.decode(trimmed) }.getOrNull()?.let { return Target.Invite(Joining.origin(trimmed, it)) }
            when (val parsed = ConnectLink.parse(trimmed)) {
                is ConnectLink.Node -> return Target.Node(parsed.origin, parsed.provider)
                is ConnectLink.Invite -> return Target.Invite(parsed.origin)
                else -> {}
            }
            if (debug) {
                // (An emulator's computer over plain http: a debug build's alone, as pairing takes it.)
                Regex("http://10\\.0\\.2\\.2(:[0-9]{1,5})?/?", RegexOption.IGNORE_CASE).matchEntire(trimmed)?.let { return Target.Node(trimmed.lowercase().trimEnd('/'), null) }
            }
            if ("://" in trimmed || trimmed.any { it.isWhitespace() }) return null
            return Origins.strict("https://$trimmed")?.let { Target.Node(it, null) }
        }

        /** What's wrong with an address in the field that names no node, in words; null where nothing is said. */
        fun unsaid(text: String, debug: Boolean): String? {
            val trimmed = text.trim()
            if (trimmed.isEmpty() || target(trimmed, debug) != null) return null
            if (Joining.holdsUser(trimmed)) return "That address has a name and an @ before its host, so it would go somewhere other than it shows."
            if (trimmed.startsWith("http://", ignoreCase = true)) return "This ${ThisDevice.kind} reaches your node over HTTPS: use its https:// address."
            return null
        }
    }
}
