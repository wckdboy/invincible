import XCTest

/*
 * A chat shows a task it gave once (the web's 5f4c4179; the owner's phone rule of 28 November 2026, nothing over the message
 * box the chat already says): in the card under the answer that gave it, not in the strip at its foot too, and stopped from
 * the card row's ⋯. Named to run after PerfTests, which measure the latest chat: this makes one.
 */
final class TaskGivenOnceTests: XCTestCase {
    @MainActor
    func testATaskInHandIsSaidOnceAndStoppedFromItsRow() throws {
        let node = try DevNode.named()
        let gave = try node.give()
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        app.open(try XCTUnwrap(URL(string: "invincible://chat/\(gave.chat)")))
        let chat = app.descendants(matching: .any)["chat.screen"]
        XCTAssertTrue(chat.waitForExistence(timeout: 15), "The chat never opened")
        let row = chat.descendants(matching: .any)["given.\(gave.task)"]
        XCTAssertTrue(row.waitForExistence(timeout: 20), "The card has no row for the task it gave")
        let more = chat.descendants(matching: .any)["given.more.\(gave.task)"]
        XCTAssertTrue(more.waitForExistence(timeout: 15), "A task in hand has no ⋯ on its row")
        let frame = row.frame
        // The strip has been asked for by now, and leaves it out.
        settle(4)
        XCTAssertFalse(chat.descendants(matching: .any)["underway.stop.\(gave.task)"].exists, "The strip says the task the card shows again")
        XCTAssertGreaterThanOrEqual(more.frame.width.rounded(), 44)
        XCTAssertGreaterThanOrEqual(more.frame.height.rounded(), 44)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "A task in hand, said once"
        shot.lifetime = .keepAlways
        add(shot)
        more.tap()
        let stop = app.descendants(matching: .any)["given.stop.\(gave.task)"]
        XCTAssertTrue(stop.waitForExistence(timeout: 5), "Its ⋯ has no Stop")
        stop.tap()
        let gone = Date().addingTimeInterval(20)
        while more.exists, Date() < gone { settle(0.3) }
        XCTAssertFalse(more.exists, "Stopped, its row still offers a ⋯")
        XCTAssertTrue(row.label.contains("Stopped"), "Stopped, its row says: \(row.label)")
        XCTAssertEqual(row.frame.height, frame.height, accuracy: 0.5, "Its row moved as it stopped")
    }
}
