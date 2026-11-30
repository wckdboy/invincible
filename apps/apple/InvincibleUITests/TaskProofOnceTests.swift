import XCTest

/*
 * An iPad's task says its proof once: in its details' summary while they are beside its thread, in the thread's one line
 * while they are closed. Its receipt says where the work went, and neither's proof again.
 */
final class TaskProofOnceTests: XCTestCase {
    @MainActor
    func testItsProofIsSaidOnceWithItsDetailsOpenAndClosed() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "An iPhone's details are a sheet over the thread")
        let node = try DevNode.named()
        let shipped = try XCTUnwrap(try node.tasks().shipped, "The dev node has no shipped task")
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        XCUIDevice.shared.orientation = .landscapeLeft
        app.open(try XCTUnwrap(URL(string: "invincible://task/\(shipped)")))
        XCTAssertTrue(app.descendants(matching: .any)["task.screen"].waitForExistence(timeout: 15), "The task never opened")
        let line = app.descendants(matching: .any)["task.verdict"], summary = app.descendants(matching: .any)["proof.summary"]
        let receipt = app.descendants(matching: .any)["receipt"], details = app.buttons["task.details"]
        // Closed (as they are until opened; they may have been left open by a run before).
        if summary.waitForExistence(timeout: 5) { details.tap() }
        XCTAssertTrue(line.waitForExistence(timeout: 10), "Its details closed, the thread has no proof line")
        XCTAssertTrue(receipt.waitForExistence(timeout: 10), "It has no receipt")
        settle(1)
        XCTAssertFalse(summary.exists)
        XCTAssertFalse(says(receipt, "gate passed"), "The line says its proof, and its receipt says it again")
        XCTAssertTrue(says(receipt, "example/workspace"), "Its receipt doesn't say where its work went")
        shot(app, "Its details closed")
        line.tap()
        XCTAssertTrue(summary.waitForExistence(timeout: 10), "Its proof line opened no summary")
        settle(1.5)
        XCTAssertFalse(line.exists, "Its summary is beside the thread, and the thread's line says its proof again")
        XCTAssertFalse(says(receipt, "gate passed"), "Its summary is beside the thread, and its receipt says its proof again")
        XCTAssertFalse(says(receipt, "of $3.00"), "Its summary is beside the thread, and its receipt says its cost again")
        XCTAssertTrue(says(receipt, "example/workspace"), "Its receipt doesn't say where its work went")
        shot(app, "Its details open")
        details.tap()
        XCTAssertTrue(line.waitForExistence(timeout: 10), "Its details closed again, the thread's proof line didn't come back")
    }

    @MainActor private func says(_ element: XCUIElement, _ words: String) -> Bool {
        element.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch.exists
    }

    @MainActor private func shot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
