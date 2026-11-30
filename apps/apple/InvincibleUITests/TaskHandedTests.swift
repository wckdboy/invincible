import XCTest

/*
 * A task another node handed over says which node, in core's words, wherever it shows: its agent's row on Home, its thread's
 * head and over its answers, and what waits on you. Never an id. Named to run after PerfTests.
 */
final class TaskHandedTests: XCTestCase {
    @MainActor
    func testWhatAnotherNodeHandedOverSaysWhichNode() throws {
        let node = try DevNode.named()
        try node.handed(true)
        defer { try? node.handed(false) }
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'home.agent.' AND value CONTAINS 'laptop hands over'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 30), "No row on Home says which node hands its task over")
        XCTAssertFalse((row.value as? String)?.contains("n_h") == true)
        shot(app, "Home, handed over")
        app.openNeeds()
        let asks = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'laptop hands over to'")).firstMatch
        XCTAssertTrue(asks.waitForExistence(timeout: 15), "What waits on you doesn't say which node asks")
        settle(1)
        shot(app, "What waits on you, handed over")
        let tasks = try node.tasks()
        app.open(try XCTUnwrap(URL(string: "invincible://task/\(try XCTUnwrap(tasks.working))")))
        let head = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'handed it over under your grant'")).firstMatch
        XCTAssertTrue(head.waitForExistence(timeout: 15), "Its thread's head doesn't say which node handed it over")
        XCTAssertTrue(head.label.hasPrefix("laptop "), head.label)
        settle(1)
        shot(app, "Its thread, handed over under your grant")
    }

    @MainActor private func shot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
