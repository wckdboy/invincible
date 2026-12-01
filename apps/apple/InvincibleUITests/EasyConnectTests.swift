import XCTest

/*
 * Easy Connect on the iPhone, against the dev node's stand-in GitHub (scripts/dev-node.ts): Join offers the sign-in the
 * node at the address you give offers, signs in through the system's web session and the node's own confirmation page,
 * and shows the code another device approves the rest by; then a sign-in's ask in Needs you says who signed in with what
 * and what it asks for, and is approved there. Each leaves the fleet and the app as the tests after expect them: its asks
 * rejected, its alerts dismissed, and the app paired by invite again (DevNode.openApp).
 *
 * With INVINCIBLE_SHOTS (TEST_RUNNER_INVINCIBLE_SHOTS) each screen is pictured in light and in dark, the app's own
 * Appearance set for the launch, as attachments named `shot-connect-<screen>-<look>`.
 */
final class EasyConnectTests: XCTestCase {
    /// The looks pictured: both where pictures were asked for, else the system's alone.
    private var looks: [String] { ProcessInfo.processInfo.environment["INVINCIBLE_SHOTS"] != nil ? ["light", "dark"] : ["system"] }

    override func tearDown() {
        try? DevNode.named().tidySignIns()
        super.tearDown()
    }

    @MainActor
    func testJoinSignsInWithWhatTheNodeOffersAndShowsTheCodeForTheRest() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        for look in looks {
            app.terminate()
            app.launchArguments = look == "system" ? [] : ["-invincible.theme", look]
            app.launch()
            app.forgetThisDevice()
            let field = app.descendants(matching: .any)["invite-link"]
            XCTAssertTrue(field.waitForExistence(timeout: 20), "The Join screen never came")
            // The node's address alone: it offers GitHub, so that is the screen's one way in, above the keyboard.
            field.tap()
            field.typeText(node.front.absoluteString)
            let github = app.buttons["signin.github"]
            XCTAssertTrue(github.waitForExistence(timeout: 15), "Join offered no sign-in for a node that offers GitHub")
            XCTAssertFalse(app.buttons["ask-to-join"].exists, "Ask to join beside the sign-in: two ways in at the foot")
            XCTAssertTrue(github.isHittable, "Continue with GitHub is under the keyboard")
            // The sign-in names the node it signs in to, its address in full.
            let named = app.staticTexts["signin.node"]
            XCTAssertTrue(named.exists, "The sign-in doesn't say which node it signs in to")
            let place = "\(node.front.host() ?? ""):\(node.front.port ?? 0)"
            XCTAssertTrue(named.label.contains("Sign in to \(place)"), "It says: \(named.label)")
            shot("01-join-signin", look)
            github.tap()
            // The system asks once whether the app may sign in there, in the simulator's own language (its Mac's), whenever it
            // gets to it: on a busy Mac that was after a wait of ten seconds had ended (1 December 2026). So it is answered for
            // as long as the node's own page hasn't come; GitHub's stand-in signs in at once, and that page asks whether to
            // connect this device.
            let pages = [app, XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")]
            var connect: XCUIElement?
            let patience = Date().addingTimeInterval(60)
            while connect == nil, Date() < patience {
                consent(naming: node.front.host() ?? "", timeout: 1)?.tap()
                connect = button(beginning: "Connect", in: pages, timeout: 2)
            }
            XCTAssertNotNil(connect, "The node's confirmation page never came\(systemAlert())")
            if look != "system" { shot("02-node-confirm", look) }
            connect?.tap()
            // Signed in: everyday use now, and the code the rest is approved by, the same as the node holds it by.
            let code = app.descendants(matching: .any)["signin-code"]
            XCTAssertTrue(code.waitForExistence(timeout: 30), "Signed in, but no code for the rest")
            let shown = (code.label).filter(\.isNumber)
            let held = try node.signedIn().map { $0.sas.filter(\.isNumber) }
            XCTAssertTrue(held.contains(shown), "The app shows \(shown); the node holds \(held)")
            shot("03-signed-in", look)
            app.buttons["signin.continue"].tap()
            let opened = Date().addingTimeInterval(30)
            while !app.opened, Date() < opened { RunLoop.current.run(until: Date().addingTimeInterval(0.2)) }
            XCTAssertTrue(app.opened, "Home never came after signing in")
            // As the tests after expect it: the ask gone, the alert dismissed, the app paired by invite again.
            try node.tidySignIns()
            app.forgetThisDevice()
        }
        try app.openApp(node)
    }

    /// A Quick Connect link opened in the app, as the Camera app opens one it read from a code: the node's address in the
    /// field, nothing asked of it until you continue (a link can name any address), then its sign-in offered, the provider
    /// the link chose first. (The app's own scanner needs a camera, which a simulator hasn't: it reads with the same
    /// parser, ConnectTests.)
    @MainActor
    func testAQuickConnectLinkOpenedInTheAppIsTakenAsAPasteIs() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        app.terminate()
        app.launch()
        app.forgetThisDevice()
        let field = app.descendants(matching: .any)["invite-link"]
        XCTAssertTrue(field.waitForExistence(timeout: 20), "The Join screen never came")
        let origin = node.front.absoluteString.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        app.open(try XCTUnwrap(URL(string: "invincible://connect?origin=\(origin)&provider=github")))
        let lookUp = app.buttons["join.lookup"]
        XCTAssertTrue(lookUp.waitForExistence(timeout: 15), "The link opened didn't wait for you to continue")
        XCTAssertEqual(field.value as? String, node.front.absoluteString, "The field doesn't hold the node's address")
        // Nothing was asked of the node before you went on: no sign-in is offered yet.
        XCTAssertFalse(app.buttons["signin.github"].waitForExistence(timeout: 2), "The node the link named was asked before you continued")
        lookUp.tap()
        XCTAssertTrue(app.buttons["signin.github"].waitForExistence(timeout: 15), "Continuing offered no sign-in")
        try app.openApp(node)
    }

    @MainActor
    func testASignInsAskSaysWhoAndWhatAndIsApprovedInNeedsYou() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        for look in looks {
            let name = "Pixel \(Int.random(in: 100...999))"
            let sas = try node.signInElsewhere(name)
            app.launchArguments = look == "system" ? [] : ["-invincible.theme", look]
            try app.openApp(node)
            // Every ask at once (your agent's chat, its ••• and Everything that waits on you): the sign-in's among them.
            app.openNeeds()
            let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision.pairing:sso.' AND NOT (identifier ENDSWITH '.answer')")).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 20), "A sign-in's ask never came to Needs you")
            for _ in 0..<6 where !row.isHittable { app.swipeUp() }
            let said = row.label
            XCTAssertTrue(said.contains("\(name) signed in with GitHub"), "Its row says: \(said)")
            XCTAssertTrue(said.contains("Asks for: "), "Its row says: \(said)")
            XCTAssertFalse(said.contains("asks to join"), "Its row says: \(said)")
            row.tap()
            let asks = app.descendants(matching: .any)["pairing.asks"]
            XCTAssertTrue(asks.waitForExistence(timeout: 10), "Its sheet says nothing of what it asks for")
            XCTAssertTrue(app.staticTexts[sas].exists, "Its sheet doesn't show its code \(sas)")
            shot("04-needs-ask", look)
            let approve = app.buttons["pairing.approve"]
            XCTAssertTrue(approve.waitForExistence(timeout: 5), "No Approve on a device that holds every scope it asks for")
            approve.tap()
            let sure = app.alerts.buttons["Approve"]
            XCTAssertTrue(sure.waitForExistence(timeout: 5), "Approving asked nothing first")
            sure.tap()
            let gone = Date().addingTimeInterval(20)
            while try node.signedIn().contains(where: { $0.name == name }), Date() < gone { RunLoop.current.run(until: Date().addingTimeInterval(0.25)) }
            XCTAssertFalse(try node.signedIn().contains { $0.name == name }, "The node still holds the ask after Approve")
        }
    }

    /// The Continue of the system's ask whether the app may sign in at `host` ("“Invincible” Wants to Use “127.0.0.1” to
    /// Sign In"), in whatever language the simulator has: a new simulator takes its Mac's, and CI's Mac is Danish ("vil
    /// bruge … til at logge ind", Annuller and Fortsæt), where looking for "Continue" left the ask on screen and the
    /// sign-in waiting on it (30 November 2026). So the ask is found by the host it names, and Continue by its place, not
    /// its words: Cancel leads a row of two, and ends a stack.
    @MainActor
    private func consent(naming host: String, timeout: TimeInterval) -> XCUIElement? {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let ask = springboard.alerts.matching(NSPredicate(format: "label CONTAINS %@", host)).firstMatch
        guard !host.isEmpty, ask.waitForExistence(timeout: timeout) else { return nil }
        let buttons = ask.buttons.allElementsBoundByIndex.map { ($0, $0.frame) }
        guard buttons.count == 2 else { return nil }
        let (first, second) = (buttons[0], buttons[1])
        let row = abs(first.1.midY - second.1.midY) < 1
        return row ? (first.1.minX > second.1.minX ? first.0 : second.0) : (first.1.minY < second.1.minY ? first.0 : second.0)
    }

    /// What a system alert on screen says, where one is (a sign-in's ask left unanswered), for a failure's message.
    @MainActor
    private func systemAlert() -> String {
        let alert = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        return alert.exists ? "; on screen, the system's alert: \(alert.label)" : ""
    }

    /// The first button whose words begin so, in any of these apps (the web session's page may be the app's or Safari's).
    @MainActor
    private func button(beginning words: String, in apps: [XCUIApplication], timeout: TimeInterval) -> XCUIElement? {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            for app in apps {
                let found = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", words)).firstMatch
                if found.exists, found.isHittable { return found }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return nil
    }

    @MainActor
    private func shot(_ screen: String, _ look: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = "shot-connect-\(screen)-\(look)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
