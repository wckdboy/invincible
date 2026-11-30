import XCTest

/*
 * A read whose work takes longer than the app waits for a word (a minute) is waited for: the node begins its answer within a
 * second and says a space every ten (#184), to an asker that says it reads what comes late. Named to run after PerfTests.
 */
final class TaskSlowTests: XCTestCase {
    @MainActor
    func testAReadOfMoreThanAMinuteIsWaitedFor() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        app.openPrimary()
        let more = app.buttons["chat.more"]
        XCTAssertTrue(more.waitForExistence(timeout: 10))
        settle(3)
        try node.slow("conversations", ms: 66_000)
        let asked = Date()
        more.tap()
        let chats = app.buttons["chats"].exists ? app.buttons["chats"] : app.buttons.matching(NSPredicate(format: "label == 'All chats'")).firstMatch
        XCTAssertTrue(chats.waitForExistence(timeout: 5))
        chats.tap()
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'chats.cv_'")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 90), "Its chats never came")
        XCTAssertGreaterThan(Date().timeIntervalSince(asked), 60, "The read wasn't slow")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Your chats couldn'")).firstMatch.exists)
    }
}
