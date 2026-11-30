import XCTest

/*
 * A message whose answer was lost on its way back says what is known, that it may have gone through, and sent again it is
 * there once: in an agent's room, and to your agent, whose turn is found again. Named to run after PerfTests.
 */
final class TaskOnceTests: XCTestCase {
    @MainActor
    func testAWordLostOnItsWayBackIsSaidOnce() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        let row = app.homeRow("home.agent.builder")
        XCTAssertTrue(row.waitForExistence(timeout: 20))
        row.tap()
        let box = app.descendants(matching: .any)["room.composer"]
        XCTAssertTrue(box.waitForExistence(timeout: 10))
        let words = "Look at part \(Int.random(in: 1000...9999))"
        try node.lose("/api/team/messages")
        box.tap()
        box.typeText(words)
        let send = app.buttons["Send to Builder"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        send.tap()
        let lost = app.descendants(matching: .any)["room.problem"]
        XCTAssertTrue(lost.waitForExistence(timeout: 20), "Its answer lost, nothing was said")
        XCTAssertTrue(lost.label.contains("so it may have gone through"), lost.label)
        settle(1)
        shot(app, "A word that may have gone through")
        send.tap()
        let repeated = app.descendants(matching: .any)["room.repeated"]
        XCTAssertTrue(repeated.waitForExistence(timeout: 20), "Sent again, it isn't said to have been done")
        XCTAssertTrue(repeated.label.hasPrefix("Already done at "), repeated.label)
        settle(1)
        shot(app, "Said once")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", words)).count, 1, "It is there twice")
    }

    @MainActor
    func testAMessageLostOnItsWayBackIsRetriedAsItWent() throws {
        let node = try DevNode.named()
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        app.newChat()
        let box = app.descendants(matching: .any)["composer"]
        XCTAssertTrue(box.waitForExistence(timeout: 10))
        let words = "Say hello, part \(Int.random(in: 1000...9999))"
        try node.lose("/api/chat")
        box.tap()
        box.typeText(words)
        app.buttons["Send"].firstMatch.tap()
        let retry = app.buttons["answer.retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 60), "Its answer lost, no Retry was offered")
        settle(1)
        shot(app, "A message that may have gone through")
        retry.tap()
        XCTAssertTrue(app.descendants(matching: .any)["primary-answer"].waitForExistence(timeout: 30), "Retried, its answer never came")
        settle(1)
        shot(app, "Its turn found again")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label == %@", words)).count, 1, "It is there twice")
        XCTAssertFalse(retry.exists)
    }

    @MainActor private func shot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
