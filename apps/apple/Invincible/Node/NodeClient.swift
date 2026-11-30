import Foundation
import Synchronization

/**
 * The node this device speaks to, as that node proved it (NodeProof), shared by every copy of a client and, per pairing, by
 * all that speaks to it in this process (`shared`): what each request signs names (RequestAuth's v2), and whether
 * anything but whoami is sent at all (the slice 8 note's item 11; the review of apps-name-node's rules 1 to 3):
 * - until the node at its address has proved itself here (`proven`), what is asked waits (`ready`), and is signed once
 *   it has, so it names the node the proof pinned;
 * - once it proved to be another, or its proof failed (`refused`), nothing is sent but whoami's proof, asked again, and
 *   only a proof that holds lifts that (`proved`);
 * - a whoami that got no answer that proves anything leaves the refusal as it was, and otherwise is what waits is told
 *   (`unanswered`), until the next look asks again.
 */
final class NodePin: Sendable {
    private struct State: Sendable {
        var node: String?
        var refused: NodeError?
        var proven = false
        var unanswered: NodeError?
        var waiting: [UUID: CheckedContinuation<Void, any Error>] = [:]
        /// How many times the node was seen gone (reset): a proof asked before the last counts for nothing.
        var epoch = 0
        /// The connections what is asked goes over, made by the last proof that held, for the node as it is now (nil: none
        /// since it was seen gone).
        var session: URLSession?
        /// Sessions a proof that held put by, ended once the lock is let go.
        var retired: [URLSession] = []
        /// How many sessions were made (each proof that held makes one): which the current one is.
        var made = 0
        /// How much of changes' keys it takes, as its whoami said when its proof held (ChangeKey): 0, none.
        var changeKeys = 0

        /// A proof held: what is asked from now on goes over connections made from now on, the ones before let go.
        mutating func connect() {
            if let session { retired.append(session) }
            session = NodeClient.newSession()
            made += 1
        }

        /// What what waits is told now, or nil: it waits on.
        var answer: Result<Void, any Error>? {
            if let refused { return .failure(refused) }
            if proven { return .success(()) }
            if let unanswered { return .failure(unanswered) }
            return nil
        }
    }

    private let state: Mutex<State>

    /// `proven`: no proof is waited for (a client with nothing to prove, as the tests' are).
    init(_ node: String? = nil, proven: Bool = false) {
        var start = State(node: node, proven: proven)
        if proven { start.connect() }
        state = Mutex(start)
    }

    /// One pin per pairing in this process (its node's origin and this device), so whatever speaks to the node shares its
    /// proof and its refusal: the session, and a notification's answer (the review of apps-name-node, L3).
    static func shared(origin: URL, device: String, node: String?) -> NodePin {
        pins.withLock { pins in
            let key = "\(origin.absoluteString) \(device)"
            if let pin = pins[key] { return pin }
            let pin = NodePin(node)
            pins[key] = pin
            return pin
        }
    }

    private static let pins = Mutex<[String: NodePin]>([:])

    var node: String? { state.withLock { $0.node } }
    var refused: NodeError? { state.withLock { $0.refused } }
    var proven: Bool { state.withLock { $0.proven } }
    var epoch: Int { state.withLock { $0.epoch } }
    var changeKeys: Int {
        get { state.withLock { $0.changeKeys } }
        set { state.withLock { $0.changeKeys = newValue } }
    }
    /// Whether what goes to `path` may have a key: a node that doesn't know of one there refuses it.
    func takesKey(_ path: String) -> Bool { changeKeys >= ChangeKey.from(path) }
    /// Whether what is typed into a terminal may be numbered.
    var numbers: Bool { changeKeys >= ChangeKey.numbered }

    /// The connections this pairing's requests go over (NodeClient's), never a proof's (each has its own): made by a proof
    /// that held, for the node as it is now (pin, proved, older), each time anew, the ones before let go, and by nothing
    /// else; none once the node is seen gone (reset), until one does, so a request finds none and throws. Nothing made
    /// before a proof, or while the node was gone, carries what is asked after it. A session keeps a connection pool: one
    /// that whatever held the node's port reached would go on carrying requests once the node came back, whatever a proof
    /// at the port said (the Mac shell's fourth check of 28 November 2026, M1). One made, after the node was seen gone, by
    /// the first thing that asked did: the page's reach probe, while a squatter held the port (the fifth check's P1).
    ///
    /// Handed out as tasks, never as the session itself: a task is made on it under the pin's lock, so no proof lets the
    /// session go between the two. A task made before `finishTasksAndInvalidate()` runs to its end, but one made after it
    /// aborts the app ("Task created in a session that has been invalidated"), which a request that had just picked up the
    /// session did as a proof let it go (the sixth check's L1).
    func task(for request: URLRequest, delegate: any URLSessionDataDelegate) throws -> URLSessionDataTask {
        try state.withLock { state in
            guard let session = state.session else {
                throw NodeError(status: 0, message: "The node was seen gone, and hasn't proved itself since.", unreachable: true)
            }
            let task = session.dataTask(with: request)
            task.delegate = delegate
            return task
        }
    }

    /// Which connections those are, by when they were made (nil: none): a test's, to tell one proof's from another's.
    var connections: Int? { state.withLock { $0.session == nil ? nil : $0.made } }

    /// The node was seen gone (its stream ended, a read found nothing there): what is asked from now on waits for a fresh
    /// proof, made after this (a proof asked before counts for nothing: `epoch`), and goes over connections made after it;
    /// what is under way ends on the ones it had. Never trusted again in place.
    func reset() {
        let old = state.withLock { state -> URLSession? in
            state.epoch += 1
            state.proven = false
            state.unanswered = nil
            defer { state.session = nil }
            return state.session
        }
        old?.finishTasksAndInvalidate()
    }

    /// Returns once the node has proved itself here, or throws why nothing is sent: it proved to be another, its proof
    /// failed, or the last whoami got no answer that proves anything. Until one of those, waits.
    func ready() async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                let now = state.withLock { state -> Result<Void, any Error>? in
                    if let answer = state.answer { return answer }
                    // (Cancelled before it waits: its handler has run already, and would never find it.)
                    if Task.isCancelled { return .failure(CancellationError()) }
                    state.waiting[id] = continuation
                    return nil
                }
                if let now { continuation.resume(with: now) }
            }
        } onCancel: {
            state.withLock { $0.waiting.removeValue(forKey: id) }?.resume(throwing: CancellationError())
        }
    }

    /// Its first proof held: pinned, and proven (unless the node was seen gone since it was asked, `at`), over connections
    /// made from now on.
    func pin(_ node: String, at epoch: Int? = nil) { settle { if epoch == nil || $0.epoch == epoch { $0.node = node; $0.proven = true; $0.refused = nil; $0.unanswered = nil; $0.connect() } } }
    /// Its proof held for the node pinned (unless the node was seen gone since it was asked, `at`), over connections made
    /// from now on.
    func proved(at epoch: Int? = nil) { settle { if epoch == nil || $0.epoch == epoch { $0.proven = true; $0.refused = nil; $0.unanswered = nil; $0.connect() } } }
    /// Before the cutoff, with none pinned, a node from before answered with no proof: spoken to as before (unless the node
    /// was seen gone since it was asked, `at`), over connections made from now on, unless a refusal stands, which no proof
    /// at all lifts (the re-check of apps-name-node, R1).
    func older(at epoch: Int? = nil) { settle { if $0.refused == nil, epoch == nil || $0.epoch == epoch { $0.proven = true; $0.unanswered = nil; $0.connect() } } }
    /// It proved to be another, or its proof failed: nothing more is sent but whoami's proof until it proves to be this one.
    func refuse(_ why: NodeError) { settle { $0.refused = why; $0.proven = false } }
    /// Whoami is being asked: what waits waits for its answer (a refusal stays as it is).
    func asking() { state.withLock { if !$0.proven { $0.unanswered = nil } } }
    /// Whoami got no answer that proves anything: what waits is told so, unless the node proved itself before or a refusal
    /// stands, which this changes nothing of.
    func unanswered(_ why: NodeError) { settle { if !$0.proven && $0.refused == nil { $0.unanswered = why } } }

    private func settle(_ change: (inout State) -> Void) {
        let (told, retired) = state.withLock { state -> ([(CheckedContinuation<Void, any Error>, Result<Void, any Error>)], [URLSession]) in
            change(&state)
            let retired = state.retired
            state.retired = []
            guard let answer = state.answer else { return ([], retired) }
            defer { state.waiting = [:] }
            return (state.waiting.values.map { ($0, answer) }, retired)
        }
        for session in retired { session.finishTasksAndInvalidate() }
        for (continuation, answer) in told { continuation.resume(with: answer) }
    }
}

/**
 * This device talking to its node. Every /api request is signed with the device key over (method, path, time, nonce,
 * body hash) and the node it is for (`pin`), and sent with exactly those bytes, as the PWA's `signedFetch` does
 * (apps/web/src/api.ts). Nothing is cached, no cookie is kept, and a redirect is never followed: a signed request goes
 * only where it was meant to go.
 */
struct NodeClient: Sendable {
    let origin: URL
    let signer: any RequestSigner
    let pin: NodePin
    private let clock: @Sendable () -> Date
    private let nonce: @Sendable () -> String
    /// How long the next of an answer at a path is waited for, whatever the whole takes (wait(for:)).
    private let wait: @Sendable (String) -> TimeInterval
    /// The same for a change sent with a key, so to a node that begins every answer within a second: three of its spaces
    /// missed, as the web waits.
    private let keyedWait: TimeInterval
    /// And for one its sender numbers and sends again itself (the web's NUMBERED_MS).
    private let numberedWait: TimeInterval

    init(origin: URL, signer: any RequestSigner, pin: NodePin = NodePin(), clock: @escaping @Sendable () -> Date = { .now }, nonce: @escaping @Sendable () -> String = { RequestAuth.newNonce() }, wait: @escaping @Sendable (String) -> TimeInterval = { NodeClient.wait(for: $0) }, keyedWait: TimeInterval = 30, numberedWait: TimeInterval = 5) {
        self.origin = origin
        self.signer = signer
        self.pin = pin
        self.clock = clock
        self.nonce = nonce
        self.wait = wait
        self.keyedWait = keyedWait
        self.numberedWait = numberedWait
    }

    /// A session as every request of this device's goes over: nothing cached, no cookie kept, never a redirect followed.
    static func newSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.urlCache = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
    }

    /// The session for what isn't a pairing's requests: this Mac's own node asked with its admin credential (MacNode), and
    /// a pairing being made (NodePairTransport).
    static let unpinned: URLSession = newSession()

    /// How long the node lets a project's git work run inside the one request that asked, in seconds (packages/node's
    /// project-git.ts, held to it by the vectors): a clone, then a look at the checkout's git.
    enum ProjectGit {
        static let clonePath = "/api/projects/clone"
        static let cloneSeconds: TimeInterval = 900
        static let lookSeconds: TimeInterval = 60
    }

    /// How long a request waits for the next of the node's answer: a minute (the node begins one within a second and says a
    /// space every ten until it is whole, #184; a node from before only a POST's), or, where a node from before holds the
    /// request open while it works, as long as it lets that work run and a minute more. A project's first clone is one: the
    /// node clones inside the request and stops the clone if the request goes, so a clone longer than a minute was cut short
    /// (until 27 November 2026).
    static func wait(for path: String) -> TimeInterval {
        path == ProjectGit.clonePath ? ProjectGit.cloneSeconds + ProjectGit.lookSeconds + 60 : 60
    }

    /// The request, signed. `path` is the path and query, exactly as the node will read them back. It waits `timeout`, else
    /// as long as its path needs (wait(for:)). Signed for the pinned node (`named`; never for whoami's proof), and never
    /// made once a node at this address proved to be another (NodePin.refused), but for whoami's proof (`proving`), which
    /// is how it proves to be this device's again. What sends it waits first for the node's proof (NodePin.ready).
    func request(_ method: String, _ path: String, body: Data?, timeout: TimeInterval? = nil, named: Bool = true, proving: Bool = false) throws -> URLRequest {
        if !proving, let refused = pin.refused { throw refused }
        guard path.hasPrefix("/"), let url = URL(string: path, relativeTo: origin)?.absoluteURL else {
            throw NodeError(status: 0, message: "\(path) isn't a path on the node")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout ?? wait(String(path.prefix { $0 != "?" })))
        request.httpMethod = method
        let headers = try RequestAuth.headers(signer: signer, method: method, path: path, body: body ?? Data(), ts: RequestAuth.timestamp(clock()), nonce: nonce(), node: named ? pin.node : nil)
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        request.setValue(TimeZone.current.identifier, forHTTPHeaderField: RequestAuth.Header.zone)
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "content-type")
        }
        return request
    }

    func get<T: Decodable>(_ path: String, as type: T.Type = T.self) async throws -> T {
        try await read(path, as: type).value
    }

    /// Whoami, asked with `challenge`, which the node answers with its proof of which node it is (NodeProof). Signed for
    /// no node, as whoami's always is taken: so another node at this address still says which it is.
    func provenWhoami(challenge: String) async throws -> (said: NodeProof.Said, me: WhoAmI?) {
        // (A session of its own, made for it and let go after: no connection kept from before carries a proof.)
        let session = Self.newSession()
        defer { session.finishTasksAndInvalidate() }
        let data = try await send(request("GET", "/api/whoami?challenge=\(challenge)", body: nil, named: false, proving: true), on: session)
        return (try decode(NodeProof.Said.self, from: data), try? JSONDecoder().decode(WhoAmI.self, from: data))
    }

    /// Whoami, asked with a fresh challenge and judged against the pin (NodeProof.judge, as `now` stands), and the pin set
    /// as the judgement says: pinned (`pin`; whoever keeps the pairing saves it), proven, or refused. An answer that proves
    /// nothing throws, and leaves a refusal as it was (NodePin.unanswered).
    func prove(check: NodeProof.Checker, now: @Sendable () -> Date = { .now }) async throws -> (proven: NodeProof.Proven, me: WhoAmI?) {
        let challenge = NodeProof.challenge()
        let epoch = pin.epoch
        pin.asking()
        let answer: (said: NodeProof.Said, me: WhoAmI?)
        do {
            answer = try await provenWhoami(challenge: challenge)
        } catch let error as NodeError {
            pin.unanswered(error)
            throw error
        }
        let proven = NodeProof.judge(pinned: pin.node, said: answer.said, challenge: challenge, now: now(), check: check)
        // (The node seen gone while it was asked: this proof counts for nothing, and the next is asked.)
        guard pin.epoch == epoch else { throw NodeError(status: 0, message: "The node was seen gone while it was asked which it is.", unreachable: true) }
        // (What it takes is known before anything is sent to it.)
        switch proven {
        case .pin, .same, .older: pin.changeKeys = ChangeKey.level(answer.me)
        case .other, .failed: break
        }
        switch proven {
        case .pin(let id): pin.pin(id, at: epoch)
        case .same: pin.proved(at: epoch)
        case .older: pin.older(at: epoch)
        case .other(let id): pin.refuse(.notYours(other: id))
        case .failed: pin.refuse(.notYours(other: nil))
        }
        return (proven, answer.me)
    }

    /// A GET answered as `T`, and the bytes it came in (to keep a part of them: KeptTable).
    func read<T: Decodable>(_ path: String, as type: T.Type = T.self) async throws -> (value: T, bytes: Data) {
        try await pin.ready()
        let data = try await answer("GET", path, body: nil)
        return (try decode(T.self, from: data), data)
    }

    /// The node's JSON answer, asked so that it begins within a second and says a late failure whole (RequestAuth.readsLate): one
    /// that came late is thrown, as a quick one is.
    private func answer(_ method: String, _ path: String, body: Data?, timeout: TimeInterval? = nil) async throws -> Data {
        let data = try await send(request(method, RequestAuth.readsLate(path), body: body, timeout: timeout))
        // (A GET's failure comes late only to an answer that began early, with a space: any other isn't read twice to find out.
        // A POST's answer may have begun early at a node from before, its first space yet to come.)
        if method == "POST" || data.first == UInt8(ascii: " "), let late = NodeError.late(in: data) { throw late }
        return data
    }

    func post<T: Decodable>(_ path: String, _ body: some Encodable, as type: T.Type = T.self) async throws -> T {
        try await pin.ready()
        return try decode(T.self, from: await answer("POST", path, body: JSONEncoder().encode(body)))
    }

    /// A change that isn't safe to repeat, sent with a key so that it happens once however often it is sent (`one`, its
    /// place's), to a node that takes one; to one from before, without, as ever. One whose answer was lost is held, and fails
    /// as one that may have gone through. `repeated`: answered with what the first had done, and when ("Already done at
    /// 14:02"); nil: done just now.
    func once<T: Decodable>(_ one: Once, _ path: String, _ body: some Encodable, as type: T.Type = T.self) async throws -> (value: T, repeated: String?) {
        try await once(one, path, Self.object(body))
    }

    func once<T: Decodable>(_ one: Once, _ path: String, _ body: [String: JSONValue], as type: T.Type = T.self) async throws -> (value: T, repeated: String?) {
        try await pin.ready()
        let sent = one.begin(path, body)
        let keyed = pin.takesKey(path)
        // (Called off on its way, it may have gone through too.)
        var lost = true
        defer { one.end(sent, lost: lost) }
        do {
            let data = try await answer("POST", path, body: Self.encoded(keyed ? sent.keyed : sent.body), timeout: keyed ? min(keyedWait, wait(path)) : nil)
            let value = try decode(T.self, from: data)
            lost = false
            return (value, ChangeKey.alreadyDone(data))
        } catch let error as NodeError {
            lost = error.unknown && !error.unknownByNode
            throw error.ofChange(keyed: keyed)
        }
    }

    /// A change its sender numbers and sends again itself, so that it happens once (what is typed into a terminal): a failure
    /// is as it came, and soon (`numberedWait`), since sending it again is safe. NodeError.answerLost says whether to.
    func numbered(_ path: String, _ body: some Encodable) async throws {
        try await pin.ready()
        _ = try await answer("POST", path, body: JSONEncoder().encode(body), timeout: min(numberedWait, wait(path)))
    }

    /// A body as the object it is in JSON, so that the same change sent again is known for the same.
    static func object(_ body: some Encodable) throws -> [String: JSONValue] {
        try JSONDecoder().decode([String: JSONValue].self, from: JSONEncoder().encode(body))
    }

    /// A change's bytes, its fields in their order: sent again, it is the same bytes.
    private static func encoded(_ body: some Encodable) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return try encoder.encode(body)
    }

    static let chatPath = "/api/chat"

    /// A message to your agent, with its key (`one`'s): its turn's events, from its start; sent again after its answer was
    /// lost, the same turn's. Its first event says that it was taken; ended before one, it may have gone through, and is held.
    func chat(_ one: Once, _ body: [String: JSONValue], alive: (@Sendable () -> Void)? = nil) -> AsyncThrowingStream<ChatEvent, any Error> {
        AsyncThrowingStream { continuation in
            let sending = Sending(one)
            let task = Task {
                do {
                    try await pin.ready()
                } catch {
                    return continuation.finish(throwing: error)
                }
                let keyed = pin.takesKey(Self.chatPath)
                guard let sent = sending.begin(Self.chatPath, body) else { return }
                do {
                    for try await event in events(Self.chatPath, JSONValue.object(keyed ? sent.keyed : sent.body), alive: alive) {
                        sending.end(lost: false)
                        continuation.yield(event)
                    }
                    guard sending.told || Task.isCancelled else { throw NodeError(status: 0, message: "\(origin.host() ?? "The node") stopped answering.", unreachable: true, unknown: true) }
                    continuation.finish()
                } catch {
                    guard !sending.told, let failed = error as? NodeError else { return continuation.finish(throwing: error) }
                    sending.end(lost: failed.unknown && !failed.unknownByNode)
                    continuation.finish(throwing: failed.ofChange(keyed: keyed))
                }
            }
            continuation.onTermination = { _ in
                // (Left before a word of it came: it may have gone through, and is held by the time whoever left goes on.)
                sending.end(lost: true)
                task.cancel()
            }
        }
    }

    /// A message on its way, and what came of it, told once.
    private final class Sending: Sendable {
        private let one: Once
        private let state = Mutex<(sent: Once.Sent?, told: Bool)>((nil, false))

        init(_ one: Once) { self.one = one }

        var told: Bool { state.withLock { $0.told } }

        /// Begun, unless it was left before it began (nil: nothing is sent).
        func begin(_ path: String, _ body: [String: JSONValue]) -> Once.Sent? {
            state.withLock { state in
                guard !state.told else { return nil }
                let sent = one.begin(path, body)
                state.sent = sent
                return sent
            }
        }

        func end(lost: Bool) {
            let sent = state.withLock { state -> Once.Sent? in
                guard !state.told else { return nil }
                state.told = true
                return state.sent
            }
            if let sent { one.end(sent, lost: lost) }
        }
    }

    /// A POST answered with bytes (a file of yours kept on the node): the bytes as they are.
    func bytes(_ path: String, _ body: some Encodable) async throws -> Data {
        try await pin.ready()
        return try await send(request("POST", path, body: JSONEncoder().encode(body)))
    }

    /// A POST answered with server-sent events (the primary's chat): each event as it arrives. Ending the stream (its
    /// consumer goes away) ends the watching and nothing else: a turn the node owns runs on to its end. `alive` is told
    /// of every line that arrives, the node's beats too, so a watch that has gone quiet can be told from one that's slow.
    func events(_ path: String, _ body: some Encodable, alive: (@Sendable () -> Void)? = nil) -> AsyncThrowingStream<ChatEvent, any Error> {
        payloads(path, body, alive: alive, as: ChatEvent.init(json:))
    }

    /// The node's live stream (core's live.ts, GET /api/live): what changed, as it changes, opened again from `since` (the
    /// last cursor the node gave) when there is one. `alive` is told of every line that arrives, its beats too (LiveLink
    /// takes a stream silent for three of them for dead).
    func live(since: String? = nil, alive: @escaping @Sendable () -> Void) -> AsyncThrowingStream<LiveEvent, any Error> {
        stream({ try self.request("GET", Self.livePath(since: since), body: nil, timeout: 120) }, alive: alive, as: LiveEvent.init(json:))
    }

    /// The stream's path, opened again from `since` when it is a cursor (core's livePath): signed over exactly this, path
    /// and query, and sent as it is (a cursor holds nothing a URL escapes).
    static func livePath(since: String?) -> String {
        guard let since, LiveLink.isCursor(since) else { return "/api/live" }
        return "/api/live?since=\(since)"
    }

    /// A POST answered with server-sent events, each read as `read` reads it (one it can't read is passed over).
    func payloads<Event: Sendable>(_ path: String, _ body: some Encodable, alive: (@Sendable () -> Void)? = nil, as read: @escaping @Sendable (String) -> Event?) -> AsyncThrowingStream<Event, any Error> {
        let body = Result { try Self.encoded(body) }
        return stream({ try self.request("POST", path, body: body.get(), timeout: 120) }, alive: alive, as: read)
    }

    /// An agent's desktop as you watch it (POST /api/team/desktop/stream): its frames, each whole as its last byte comes
    /// (DesktopFrames), at most DesktopStream.behind of them waiting to be decoded (past that it ends with Behind). Ending
    /// the stream (its consumer goes away) ends the watching: the node ends the VM's encoder when its last watcher goes.
    /// The node's beats keep it from timing out while the screen is still.
    func frames(_ path: String, _ body: some Encodable) -> AsyncThrowingStream<DesktopFrame, any Error> {
        let body = Result { try JSONEncoder().encode(body) }
        // (At most DesktopStream.behind frames wait to be decoded: past that the stream ends, and is watched again.)
        let (frames, queue) = DesktopStream.queue()
        let task = Task {
            // (Made once the node has proved itself here, so it names that node: NodePin.ready.)
            var request: Result<URLRequest, any Error> = .failure(CancellationError())
            do {
                try await pin.ready()
                request = Result { try self.request("POST", path, body: body.get(), timeout: 120) }
                let (response, parts) = try await exchange(request.get())
                guard (200..<300).contains(response.statusCode) else {
                    throw NodeError.from(status: response.statusCode, headers: Self.headers(of: response), body: await Self.said(parts))
                }
                var parser = DesktopFrames()
                for try await part in parts {
                    for byte in part {
                        // (Over, by its watcher going or by falling behind: nothing more is read.)
                        if let frame = try parser.push(byte: byte), !DesktopStream.enqueue(frame, on: queue) { return }
                    }
                }
                queue.finish()
            } catch {
                queue.finish(throwing: Self.plain(error, host: request))
            }
        }
        queue.onTermination = { _ in task.cancel() }
        return frames
    }

    /// A stream of the node's events, its request made once the node has proved itself here (NodePin.ready), so it names
    /// that node.
    private func stream<Event: Sendable>(_ make: @escaping @Sendable () throws -> URLRequest, alive: (@Sendable () -> Void)?, as read: @escaping @Sendable (String) -> Event?) -> AsyncThrowingStream<Event, any Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                var request: Result<URLRequest, any Error> = .failure(CancellationError())
                do {
                    try await pin.ready()
                    request = Result { try make() }
                    let (response, parts) = try await exchange(request.get())
                    guard (200..<300).contains(response.statusCode) else {
                        throw NodeError.from(status: response.statusCode, headers: Self.headers(of: response), body: await Self.said(parts))
                    }
                    alive?()
                    var reader = SSEReader()
                    for try await part in parts {
                        for byte in part {
                            // (Every line, a beat's too: the stream is alive.)
                            if byte == 0x0A { alive?() }
                            for payload in reader.feed(CollectionOfOne(byte)) {
                                if let event = read(payload) { continuation.yield(event) }
                            }
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.plain(error, host: request))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// A GET's answer as the bytes it came in (the node's signed web app, a file of its web app): signed, once the node has
    /// proved itself here.
    func raw(_ path: String) async throws -> Data {
        try await pin.ready()
        return try await send(request("GET", path, body: nil))
    }

    /// What the Mac window's page asks of its node, sent by the app as it sends its own requests (the page makes none of its
    /// own: the Mac shell's fourth check of 28 November 2026, M1, and the lead's word that day): to the API, signed for the
    /// pinned node once it has proved itself here (NodePin.ready); the pairing's own status, which the page asks to see the
    /// node is there, unsigned, as anyone asks it. Answered with the node's status, the few of its headers the page reads,
    /// and its body in parts as they come; ending the parts' stream ends the request.
    func relay(_ method: String, _ path: String, body: Data?) async throws -> Relayed {
        let signed = path != Self.reachPath
        if signed { try await pin.ready() }
        var request: URLRequest
        if signed {
            request = try self.request(method, path, body: body, timeout: 120)
        } else {
            guard let url = URL(string: path, relativeTo: origin)?.absoluteURL else { throw NodeError(status: 0, message: "\(path) isn't a path on the node") }
            request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 12)
            request.httpMethod = method
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "content-type")
        }
        let relay = RelayTask()
        // (The reach probe asks before any proof, and over a session of its own, let go once it is answered: nothing it
        // reaches, a squatter at the node's port say, is kept for what is asked after; the fifth check's P1. A signed one
        // goes over the pairing's, its task made by the pin: NodePin.task.)
        let own = signed ? nil : Self.newSession()
        let task: URLSessionDataTask
        if let own {
            task = own.dataTask(with: request)
            task.delegate = relay
        } else {
            task = try pin.task(for: request, delegate: relay)
        }
        let stream = AsyncThrowingStream<Data, any Error> { continuation in
            relay.parts = continuation
            continuation.onTermination = { _ in task.cancel() }
        }
        let parts = Parts(stream: stream, whole: { relay.whole })
        task.resume()
        own?.finishTasksAndInvalidate()
        do {
            let response = try await withTaskCancellationHandler { try await relay.head() } onCancel: { task.cancel() }
            let headers = Self.headers(of: response).filter { ["content-type", "date", "content-disposition"].contains($0.key) }
            return Relayed(status: response.statusCode, headers: headers, parts: parts)
        } catch {
            task.cancel()
            throw Self.plain(error, host: .success(request))
        }
    }

    /// The pairing's status, as the page asks it to see its node is there (api.ts nodeReachable): unsigned, as anyone asks it.
    static let reachPath = "/link/pair/status"

    /// A request the app made for its window's page, as it is answered.
    struct Relayed: Sendable {
        let status: Int
        let headers: [String: String]
        /// Its body, in parts as they come: stopped before its end, it throws (Parts).
        let parts: Parts
    }

    /// `request` sent, its answer's body whole: on `session` (a proof's own), else on this pairing's connections, its task
    /// made by the pin (NodePin.task).
    private func send(_ request: URLRequest, on session: URLSession? = nil) async throws -> Data {
        do {
            let data: Data
            let response: URLResponse
            if let session {
                (data, response) = try await session.data(for: request)
            } else {
                let (head, parts) = try await exchange(request)
                var whole = Data()
                for try await part in parts { whole.append(part) }
                (data, response) = (whole, head)
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else { throw NodeError.from(status: status, headers: Self.headers(of: response), body: data) }
            return data
        } catch {
            throw Self.plain(error, host: .success(request))
        }
    }

    /// `request` on this pairing's connections, as it is answered: its head, and its body in parts as they come; ending the
    /// parts' stream (its reader gone) ends the request. Its task is made by the pin, under its lock (NodePin.task).
    private func exchange(_ request: URLRequest) async throws -> (response: HTTPURLResponse, parts: Parts) {
        let delegate = RelayTask()
        let task = try pin.task(for: request, delegate: delegate)
        let stream = AsyncThrowingStream<Data, any Error> { continuation in
            delegate.parts = continuation
            continuation.onTermination = { _ in task.cancel() }
        }
        let parts = Parts(stream: stream, whole: { delegate.whole })
        task.resume()
        do {
            let response = try await withTaskCancellationHandler { try await delegate.head() } onCancel: { task.cancel() }
            return (response, parts)
        } catch {
            task.cancel()
            throw error
        }
    }

    /// What an answer that refused said: its first 64 KiB, as much as came.
    private static func said(_ parts: Parts) async -> Data {
        var said = Data()
        do {
            for try await part in parts where said.count < 65_536 { said.append(part) }
        } catch {}
        return said
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        try Self.decoded(T.self, from: data)
    }

    /// The node's answer as `T`. One whose JSON holds a lone UTF-16 surrogate (a name that wasn't UTF-8, as a node before
    /// the fourth fabric review's R4-5 may have kept it in a notice) is read with each one said as U+FFFD, the replacement
    /// character, as the node now keeps them: JSONDecoder would refuse the whole answer for that one character.
    static func decoded<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            let mended = wellFormed(data)
            if mended != data, let value = try? JSONDecoder().decode(T.self, from: mended) { return value }
            // (Begun and cut off in its spaces: the network takes a connection's end for the answer's.)
            if !data.isEmpty, data.allSatisfy({ $0 == UInt8(ascii: " ") }) { throw NodeError(status: 0, message: "The node's answer stopped before its end.", unreachable: true, unknown: true) }
            // (Not JSON at all is no word of the node's: something on the way answered, or cut it short.)
            throw NodeError(status: 200, message: "The node's answer wasn't what this app reads (\(error.localizedDescription)).", unknown: (try? JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)) == nil)
        }
    }

    /// JSON with each `\uD800`–`\uDFFF` escape that isn't half of a pair (a high one followed by a low one) written as
    /// `\uFFFD`. Every other byte is as it was: an escaped backslash stays one, so `\\udcff` (a backslash, then text) is
    /// never taken for an escape.
    static func wellFormed(_ data: Data) -> Data {
        let bytes = [UInt8](data)
        let slash = UInt8(ascii: "\\"), u = UInt8(ascii: "u")
        func unit(at index: Int) -> UInt16? {
            guard index + 4 <= bytes.count else { return nil }
            return UInt16(String(decoding: bytes[index..<index + 4], as: UTF8.self), radix: 16)
        }
        var out = [UInt8]()
        out.reserveCapacity(bytes.count)
        var index = 0
        while index < bytes.count {
            guard bytes[index] == slash, index + 1 < bytes.count else {
                out.append(bytes[index])
                index += 1
                continue
            }
            if bytes[index + 1] == u, let high = unit(at: index + 2), (0xD800...0xDFFF).contains(high) {
                if (0xD800...0xDBFF).contains(high), index + 12 <= bytes.count, bytes[index + 6] == slash, bytes[index + 7] == u,
                   let low = unit(at: index + 8), (0xDC00...0xDFFF).contains(low) {
                    out.append(contentsOf: bytes[index..<index + 12])
                    index += 12
                } else {
                    out.append(contentsOf: Array("\\ufffd".utf8))
                    index += 6
                }
                continue
            }
            // Any other escape: the backslash and what it escapes, as they were.
            out.append(contentsOf: bytes[index...index + 1])
            index += 2
        }
        return Data(out)
    }

    /// The failures of a request none of which was sent (nothing answered at the address, or it wasn't one): a change that
    /// failed so isn't said to have maybe gone through.
    private static let unsent: Set<URLError.Code> = [
        .badURL, .unsupportedURL, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet, .internationalRoamingOff, .callIsActive, .dataNotAllowed,
        .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
        .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection,
    ]

    /// A failure in words: no answer at all becomes a NodeError the app can say; a cancellation stays one.
    private static func plain(_ error: any Error, host request: Result<URLRequest, any Error>) -> any Error {
        guard let failure = error as? URLError else { return error }
        if failure.code == .cancelled { return CancellationError() }
        let host = (try? request.get().url?.host()) ?? "the node"
        return NodeError(status: 0, message: "Can't reach \(host): \(failure.localizedDescription)", unreachable: true, unknown: !unsent.contains(failure.code))
    }

    private static func headers(of response: URLResponse) -> [String: String] {
        ((response as? HTTPURLResponse)?.allHeaderFields ?? [:]).reduce(into: [:]) { headers, field in
            if let name = field.key as? String, let value = field.value as? String { headers[name.lowercased()] = value }
        }
    }
}

/// A request's body in parts as they come (its task's RelayTask). It ends as if whole only where the answer did; stopped any
/// other way (its reader cancelled, its task gone) it throws, CancellationError or why, never ends early as a whole answer:
/// a picture whose view went away mid-body was otherwise kept as its first half, and a cancelled read of your chats said as
/// one the app couldn't read (the Mac shell's seventh check, N1).
struct Parts: AsyncSequence, Sendable {
    typealias Element = Data
    fileprivate let stream: AsyncThrowingStream<Data, any Error>
    /// Whether the answer came to its own end.
    fileprivate let whole: @Sendable () -> Bool

    struct AsyncIterator: AsyncIteratorProtocol {
        fileprivate var parts: AsyncThrowingStream<Data, any Error>.AsyncIterator
        fileprivate let whole: @Sendable () -> Bool

        mutating func next() async throws -> Data? {
            if let part = try await parts.next() { return part }
            guard whole() else {
                throw Task.isCancelled ? CancellationError() : NodeError(status: 0, message: "The node's answer stopped before its end.", unreachable: true, unknown: true)
            }
            return nil
        }
    }

    func makeAsyncIterator() -> AsyncIterator { AsyncIterator(parts: stream.makeAsyncIterator(), whole: whole) }
}

/// One request the app relays for its window's page: its answer's head once it comes, then its body's parts as they come
/// (a delegate of its own, so each part is handed on as the network brings it), and never a redirect.
private final class RelayTask: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var answered: Result<HTTPURLResponse, any Error>?
    private var waiting: CheckedContinuation<HTTPURLResponse, any Error>?
    private var ended = false
    var parts: AsyncThrowingStream<Data, any Error>.Continuation?

    /// Whether the answer came to its own end: its task completed with no error (Parts ends as if whole there alone).
    var whole: Bool { lock.withLock { ended } }

    /// The answer's head, once it comes (or why none will).
    func head() async throws -> HTTPURLResponse {
        try await withCheckedThrowingContinuation { continuation in
            let now = lock.withLock { () -> Result<HTTPURLResponse, any Error>? in
                if let answered { return answered }
                waiting = continuation
                return nil
            }
            if let now { continuation.resume(with: now) }
        }
    }

    private func settle(_ result: Result<HTTPURLResponse, any Error>) {
        let told = lock.withLock { () -> CheckedContinuation<HTTPURLResponse, any Error>? in
            guard answered == nil else { return nil }
            answered = result
            defer { waiting = nil }
            return waiting
        }
        told?.resume(with: result)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse) async -> URLSession.ResponseDisposition {
        if let response = response as? HTTPURLResponse { settle(.success(response)) } else { settle(.failure(URLError(.badServerResponse))) }
        return .allow
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        parts?.yield(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        settle(.failure(error ?? URLError(.badServerResponse)))
        if let error {
            parts?.finish(throwing: error)
        } else {
            lock.withLock { ended = true }
            parts?.finish()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

/// A signed request is never sent on somewhere else.
private final class NoRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
        nil
    }
}

/// What went wrong, in the node's own words where it said any.
struct NodeError: LocalizedError, Sendable, Equatable {
    /// The HTTP status; 0 when nothing answered.
    let status: Int
    let message: String
    /// The node's clock (its Date header): a device clock a minute off is refused, which isn't a revoked key.
    var serverTime: Date? = nil
    /// Nothing answered, or a proxy answered for a node that's away: try again later; it isn't a refusal.
    var unreachable = false
    /// The node at this address proved to be another than the one this device paired with (its id), or its proof failed
    /// (""): nothing more is sent there (NodePin).
    var notYourNode: String? = nil
    /// Of a change: it may have gone through. It was sent, and nobody knows what came of it (its answer was lost). It says
    /// nothing of a read.
    var unknown = false
    /// And it is the node itself that says so: what it passed on to another node was lost there, and a repeat of it would be
    /// answered so too.
    var unknownByNode = false

    /// Nobody knows what came of it, or it never left: what its sender numbers is sent again. The node's own word isn't that,
    /// nor is a node that isn't this device's.
    var answerLost: Bool { notYourNode == nil && (unreachable || (unknown && !unknownByNode)) }

    /// A change that failed, as its place is told it: one nobody knows the outcome of, that it may have gone through.
    func ofChange(keyed: Bool) -> NodeError {
        guard unknown else { return self }
        return NodeError(status: status, message: Unknown.said(message, keyed: keyed, byNode: unknownByNode), serverTime: serverTime, unreachable: unreachable, unknown: true, unknownByNode: unknownByNode)
    }

    /// The node at this address isn't this device's: it proved to be `other`, or its proof failed (nil).
    static func notYours(other: String?) -> NodeError {
        NodeError(status: 0, message: other.map { "It proved to be another node (\(String($0.dropFirst(2).prefix(8)))), not the one this device paired with." } ?? "Its proof of which node it is didn't hold.", notYourNode: other ?? "")
    }

    var errorDescription: String? { message }

    static func from(status: Int, headers: [String: String], body: Data) -> NodeError {
        let header = { (name: String) in headers.first { $0.key.lowercased() == name }?.value }
        let serverTime = header("date").flatMap(httpDate)
        // The node always answers in JSON, so anything else is what stands between: the proxy in front of a node that's away,
        // an edge whose own time ran out (524) or that failed on its own account (520). Nothing is known of what it was asked
        // for. Not a request too large to be taken (413): whoever says it, it was refused before it was read.
        if status != 413, !(header("content-type") ?? "").lowercased().contains("application/json") {
            let said = (502...504).contains(status) ? "Invincible's node isn't answering (\(status)). It may be restarting." : "Something in front of the node answered \(status)."
            return NodeError(status: status, message: said, serverTime: serverTime, unreachable: true, unknown: true)
        }
        let said = try? JSONDecoder().decode(Said.self, from: body)
        let unknown = said?.unknown == true
        return NodeError(status: status, message: said?.error ?? "The node answered \(status).", serverTime: serverTime, unknown: unknown, unknownByNode: unknown)
    }

    /// An answer that has begun can't change its status: a failure after that arrives as `{ error, status }` at 200, with a
    /// refused input's `issues`, or that nobody knows what came of it (`unknown`), and nothing else.
    static func late(in body: Data) -> NodeError? {
        guard let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
              let error = object["error"] as? String, let status = object["status"] as? Int, Set(object.keys).isSubset(of: ["error", "status", "issues", "unknown"]) else { return nil }
        let unknown = object["unknown"] as? Bool == true
        return NodeError(status: status, message: error, unknown: unknown, unknownByNode: unknown)
    }

    private struct Said: Decodable { let error: String?; let unknown: Bool? }

    private static func httpDate(_ text: String) -> Date? {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.timeZone = TimeZone(identifier: "GMT")
        format.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        return format.date(from: text)
    }
}

/// Server-sent events as the PWA's `sseData` reads them: a block ends at a blank line, and each `data:` line in it is
/// one payload, its leading whitespace dropped; comments (`: keep-alive`) and other fields are skipped. Bytes are split
/// only at newlines, which no UTF-8 character contains, so a character split across arrivals is read whole.
struct SSEReader {
    private var buffer: [UInt8] = []
    /// Up to here no blank line has been found (a boundary may still straddle the next bytes).
    private var scanned = 1

    mutating func feed(_ bytes: some Sequence<UInt8>) -> [String] {
        buffer.append(contentsOf: bytes)
        var payloads: [String] = []
        var start = 0
        var index = max(scanned, 1)
        while index < buffer.count {
            if buffer[index] == 0x0A, buffer[index - 1] == 0x0A {
                payloads += Self.payloads(in: buffer[start..<(index - 1)])
                start = index + 1
                index = start + 1
            } else {
                index += 1
            }
        }
        if start > 0 { buffer.removeFirst(start) }
        scanned = max(buffer.count, 1)
        return payloads
    }

    private static func payloads(in block: ArraySlice<UInt8>) -> [String] {
        block.split(separator: 0x0A, omittingEmptySubsequences: false).compactMap { line in
            let text = String(decoding: line, as: UTF8.self)
            return text.hasPrefix("data:") ? String(text.dropFirst(5).drop(while: \.isWhitespace)) : nil
        }
    }
}

/// What a chat answer sends as it goes (core's `ChatStreamEvent`), as far as this app reads it; anything else is kept
/// by its type, so a newer node's events pass by harmlessly.
enum ChatEvent: Equatable, Sendable {
    /// First in a turn the node owns: its id, the kept chat it belongs to, the kept message its first answer is, the
    /// role it answers as, and whether what follows first is what already happened (attaching to it later).
    case turn(id: String, conversation: String?, answer: Int?, role: String, replay: Bool)
    /// The kept chat this answer belongs to (first, when it's new).
    case conversation(id: String, title: String)
    case model(String)
    case text(String)
    /// It calls one of its tools: `input` is a short summary of the arguments.
    case tool(id: String, name: String, title: String, input: String)
    case toolResult(id: String, ok: Bool, summary: String)
    /// Archived entries it was given as context for this answer.
    case archive([ArchiveEntry])
    /// A model didn't answer, and the next on the roster was asked.
    case fallback(from: String, error: String)
    /// A message of yours reached it while it worked: what follows answers it, in the same turn.
    case steer(String)
    /// Messages of yours that hadn't reached it when the turn ended: queued first and held in a kept chat, handed back
    /// otherwise.
    case undelivered(texts: [String], queued: Bool)
    /// First in a side question's stream: its id, to bring it back by.
    case aside(id: String)
    case stopped(reason: String)
    case error(String)
    case done(ref: String)
    case other(String)

    struct ArchiveEntry: Decodable, Equatable, Sendable {
        let id: String
        let title: String
        let kind: String
        let trust: String
    }

    init?(json: String) {
        struct Frame: Decodable {
            let type: String
            let id: String?
            let conversation: String?
            let answer: Int?
            let role: String?
            let replay: Bool?
            let title: String?
            let name: String?
            let input: String?
            let ref: String?
            let text: String?
            let ok: Bool?
            let summary: String?
            let entries: [ArchiveEntry]?
            let from: String?
            let reason: String?
            let error: String?
            let texts: [String]?
            let queued: Bool?
        }
        guard let frame = try? JSONDecoder().decode(Frame.self, from: Data(json.utf8)) else { return nil }
        switch (frame.type, frame) {
        case ("turn", let f):
            guard let id = f.id else { return nil }
            self = .turn(id: id, conversation: f.conversation, answer: f.answer, role: f.role ?? "planner", replay: f.replay ?? false)
        case ("conversation", let f): guard let id = f.id else { return nil }; self = .conversation(id: id, title: f.title ?? "")
        case ("model", let f): self = .model(f.ref ?? "")
        case ("text", let f): guard let text = f.text else { return nil }; self = .text(text)
        case ("tool", let f): self = .tool(id: f.id ?? "", name: f.name ?? "", title: f.title ?? "", input: f.input ?? "")
        case ("tool_result", let f): self = .toolResult(id: f.id ?? "", ok: f.ok ?? false, summary: f.summary ?? "")
        case ("archive", let f): self = .archive(f.entries ?? [])
        case ("fallback", let f): self = .fallback(from: f.from ?? "", error: f.error ?? "")
        case ("steer", let f): guard let text = f.text else { return nil }; self = .steer(text)
        case ("undelivered", let f): self = .undelivered(texts: f.texts ?? [], queued: f.queued ?? false)
        case ("aside", let f): guard let id = f.id else { return nil }; self = .aside(id: id)
        case ("stopped", let f): self = .stopped(reason: f.reason ?? "")
        case ("error", let f): self = .error(f.error ?? "Something went wrong.")
        case ("done", let f): self = .done(ref: f.ref ?? "")
        default: self = .other(frame.type)
        }
    }
}
