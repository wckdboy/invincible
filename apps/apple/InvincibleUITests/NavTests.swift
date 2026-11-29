import XCTest

/*
 * Getting around, counted in taps from Home, where the app opens (the owner's word of 28 November 2026: "use grok bot as
 * the app look/UX. like a chat app, with the primary at the top, the other agents, and a settings menu"): your agent's
 * chat, an agent's (its details a tap on its name) and Settings one tap; Needs you two (your agent's chat, then "N more need you" under what waits
 * there); an approval two (your agent's chat, its card there); a running task two (its agent, its card); a past chat four
 * (your agent, its menu, Past chats, the chat); a link none, and a notification of what needs you none (your agent's
 * chat), on an iPhone and an iPad alike. Against the dev node's busy fleet, each from a fresh launch.
 */
final class NavTests: XCTestCase {
    @MainActor
    private func opened() throws -> XCUIApplication {
        let node = try DevNode.named()
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        return app
    }

    @MainActor
    private func shown(_ app: XCUIApplication, _ screen: String, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(app.descendants(matching: .any)[screen].waitForExistence(timeout: 10), "\(screen) never came", file: file, line: line)
    }

    /// One of Home's rows (or its bar's buttons), tapped.
    @MainActor
    private func tap(_ app: XCUIApplication, _ row: String, file: StaticString = #filePath, line: UInt = #line) {
        let chosen = app.homeRow(row)
        XCTAssertTrue(chosen.waitForExistence(timeout: 10), "No \(row) on Home", file: file, line: line)
        chosen.tap()
    }

    @MainActor
    func testYourAgentsChatIsOneTap() throws {
        let app = try opened()
        tap(app, "home.primary")
        shown(app, "chat.screen")
    }

    @MainActor
    func testAnAgentIsOneTap() throws {
        let app = try opened()
        let agent = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'home.agent.'")).firstMatch
        XCTAssertTrue(agent.waitForExistence(timeout: 10), "No agent on Home")
        agent.tap()
        shown(app, "agent.screen")
        // What it is and how its day stands: a tap on its name in the bar (Grok Bot's pill).
        let pill = app.descendants(matching: .any)["agent.pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "No name pill in the agent's bar")
        pill.tap()
        shown(app, "agent.about.screen")
    }

    @MainActor
    func testSettingsIsOneTap() throws {
        let app = try opened()
        tap(app, "home.settings")
        shown(app, "settings.screen")
    }

    /// Home's + and its search sit at its foot, within a thumb's reach (the owner's word of 28 November 2026: "move the
    /// create new chat/agent/room down to the right bottom, same goes for the search"), on an iPhone and an iPad alike:
    /// each there to tap, in the screen's bottom quarter, + at the right; read after the list, search then +; searching,
    /// the field above the keyboard, and Cancel puts the pill back.
    @MainActor
    func testNewAndSearchAreAtHomesFoot() throws {
        let app = try opened()
        let search = app.buttons["home.search.open"]
        let new = app.buttons["home.new"]
        XCTAssertTrue(search.waitForExistence(timeout: 10), "No search on Home")
        XCTAssertTrue(new.waitForExistence(timeout: 5), "No + on Home")
        let screen = app.frame
        for one in [search, new] {
            XCTAssertTrue(one.isHittable, "\(one.identifier) can't be tapped")
            XCTAssertGreaterThanOrEqual(one.frame.minY, screen.maxY - screen.height / 4, "\(one.identifier) isn't in the screen's bottom quarter")
        }
        XCTAssertGreaterThan(new.frame.minX, search.frame.minX, "+ isn't at the right of search")
        // Read after the list: its rows, then search, then +.
        let tree = app.debugDescription
        if let row = tree.range(of: "'home.primary'"), let pill = tree.range(of: "'home.search.open'"), let plus = tree.range(of: "'home.new'") {
            XCTAssertTrue(row.lowerBound < pill.lowerBound && pill.lowerBound < plus.lowerBound, "Home isn't read as its list, then search, then +")
        } else {
            XCTFail("Home's rows, its search or its + aren't in the accessibility tree")
        }
        // Searching: the field, over the keyboard where one shows; Cancel puts the pill back.
        search.tap()
        let field = app.textFields["home.search"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "Search opened no field")
        let keyboard = app.keyboards.firstMatch
        if keyboard.waitForExistence(timeout: 3) {
            XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY + 1, "The search field is under the keyboard")
        }
        app.buttons["home.search.cancel"].tap()
        XCTAssertTrue(search.waitForExistence(timeout: 5), "Cancel didn't put the search pill back")
    }

    /// An approval's link (a notification's, `invincible://approval/<id>`) opens the ask in its own chat, its card over
    /// it: the release bot's, no agent's, in your agent's chat (the lead, 28 November 2026: no Needs you screen).
    @MainActor
    func testAnApprovalsLinkOpensItInItsChat() throws {
        let node = try DevNode.named()
        let app = try opened()
        let id = try XCTUnwrap(node.approvals().first, "The dev node holds no approval")
        app.open(try XCTUnwrap(URL(string: "invincible://approval/\(id)")))
        shown(app, "approval.card")
        // Behind its card, your agent's chat.
        XCTAssertTrue(app.descendants(matching: .any)["chat.screen"].exists, "The approval's link opened no chat behind its card")
    }

    /// A notification of what needs you (one that names no place: the node's needs-you, a question, news) opens your
    /// agent's chat, whose ••• lists every ask at once, on an iPhone and an iPad alike: never a Needs you screen (an iPad's
    /// opened one). From another chat, so the move is seen. (No notification can be tapped here: a Debug build takes
    /// `invincible://notification/<kind>` as one tapped, Push.tapped.)
    @MainActor
    func testANotificationOfWhatNeedsYouOpensYourAgentsChat() throws {
        let app = try opened()
        tap(app, "home.agent.builder")
        shown(app, "agent.screen")
        app.open(try XCTUnwrap(URL(string: "invincible://notification/needs-you")))
        shown(app, "chat.screen")
        XCTAssertFalse(app.descendants(matching: .any)["needs.screen"].exists, "A notification of what needs you opened a Needs you screen")
    }

    /// A new chat's welcome lists what your agent asks you, four at most, then "N more in Needs you": every ask at once,
    /// over your agent's chat (the sheet its ••• opens), on an iPhone and an iPad alike. (It went nowhere on an iPhone,
    /// already in your agent's chat, and to a Needs you screen in place of the chat on an iPad.)
    @MainActor
    func testMoreAsksInANewChatOpenEveryAskOverIt() throws {
        let app = try opened()
        app.newChat()
        shown(app, "chat.screen")
        let more = app.buttons.matching(NSPredicate(format: "label ENDSWITH 'more in Needs you'")).firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 10), "A new chat's welcome counts no more asks")
        for _ in 0..<4 where !more.isHittable { app.swipeUp() }
        more.tap()
        shown(app, "needs.screen")
        XCTAssertTrue(app.descendants(matching: .any)["chat.screen"].exists, "Every ask at once opened with no chat behind it")
    }

    /// Every ask at once (the lead, 28 November 2026: no Needs you screen; your agent's ••• lists them all).
    @MainActor
    func testEveryAskAtOnceIsThreeTaps() throws {
        let app = try opened()
        tap(app, "home.primary")
        tap(app, "chat.more")
        let asks = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Everything that waits on you'")).firstMatch
        XCTAssertTrue(asks.waitForExistence(timeout: 10), "Your agent's ••• lists no asks")
        asks.tap()
        shown(app, "needs.screen")
    }

    @MainActor
    func testAnApprovalIsTwoTaps() throws {
        let app = try opened()
        tap(app, "home.primary")
        let approval = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'decision.action:' AND NOT (identifier ENDSWITH '.answer')")).firstMatch
        XCTAssertTrue(approval.waitForExistence(timeout: 10), "No approval in your agent's chat")
        approval.tap()
        shown(app, "approval.card")
    }

    @MainActor
    func testARunningTaskIsTwoTaps() throws {
        let app = try opened()
        tap(app, "home.agent.builder")
        shown(app, "agent.screen")
        // Its timeline's card at work (the task's title and its state, Working).
        // (Its one grey word, every app's taskWord: "working".)
        let running = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'card.' AND label CONTAINS[c] 'working'")).firstMatch
        XCTAssertTrue(running.waitForExistence(timeout: 10), "No running task in Builder's chat")
        running.tap()
        shown(app, "task.screen")
    }

    @MainActor
    func testAPastChatIsFourTaps() throws {
        let app = try opened()
        tap(app, "home.primary")
        shown(app, "chat.screen")
        app.buttons["chat.more"].tap()
        let past = app.buttons["chats"]
        XCTAssertTrue(past.waitForExistence(timeout: 5), "No All chats in its menu")
        past.tap()
        let chat = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'chats.'")).firstMatch
        XCTAssertTrue(chat.waitForExistence(timeout: 10), "No past chat among them")
        chat.tap()
        shown(app, "chat.screen")
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'chats.'")).firstMatch.waitForNonExistence(timeout: 5), "The list stayed over the chat")
    }

    @MainActor
    func testALinkToATaskIsNoTap() throws {
        let node = try DevNode.named()
        let app = try opened()
        let id = try node.tasks().working
        app.open(try XCTUnwrap(URL(string: "invincible://task/\(id)")))
        shown(app, "task.screen")
    }

    /// A chat's link (a notification's, `invincible://chat/<id>`) opens that chat, its last words on screen, on an iPhone
    /// and an iPad alike: never "This chat couldn't be read" (29 November 2026: following the link let go of it first,
    /// which cancelled the chat's own read, a CancellationError).
    @MainActor
    func testALinkToAChatOpensIt() throws {
        let node = try DevNode.named()
        // One of the long chats --heavy keeps: 25 exchanges, the last of yours "SEED 25: where are we with … (25 of 25)".
        let chat = try XCTUnwrap(try node.seeded().long.first, "The dev node kept no long chat")
        let app = try opened()
        app.open(try XCTUnwrap(URL(string: "invincible://chat/\(chat)")))
        shown(app, "chat.screen")
        let last = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "(25 of 25)")).firstMatch
        XCTAssertTrue(last.waitForExistence(timeout: 15), "The chat's link opened no chat with its last words")
        let unread = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "This chat couldn't be read")).firstMatch
        XCTAssertFalse(unread.exists, "The chat's link said it couldn't be read: \(unread.label)")
    }

    /// Back from an agent's chat to Home by the screen's left edge, as a thumb goes back, and by its back button.
    @MainActor
    func testAnAgentsChatGoesBackByTheEdgeAndByItsButton() throws {
        try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "An iPad's chat is beside the list, with nothing to go back to")
        let app = try opened()
        for way in ["the edge", "its back button"] {
            tap(app, "home.agent.builder")
            shown(app, "agent.screen")
            if way == "the edge" {
                let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.55))
                edge.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.55)))
            } else {
                let back = app.navigationBars.buttons.element(boundBy: 0)
                XCTAssertTrue(back.waitForExistence(timeout: 5), "The chat has no back button")
                back.tap()
            }
            XCTAssertTrue(app.descendants(matching: .any)["agent.screen"].waitForNonExistence(timeout: 5), "Still on Builder's chat after \(way)")
            let primary = app.homeRow("home.primary")
            XCTAssertTrue(primary.waitForExistence(timeout: 5) && primary.isHittable, "Home isn't on the screen after \(way)")
        }
    }
}
