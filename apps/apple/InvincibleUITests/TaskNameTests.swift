import XCTest

/*
 * Your agent named otherwise (its node says so in whoami, read as its stream comes back) is called that on the screen you
 * are on, and everywhere after, with nothing opened again. Named to run after PerfTests, which measure the app as it is.
 */
final class TaskNameTests: XCTestCase {
    @MainActor
    func testNamedOtherwiseEveryScreenSaysItAtOnce() throws {
        let node = try DevNode.named()
        try node.name(nil)
        defer { try? node.name(nil) }
        let app = XCUIApplication()
        app.terminate()
        try app.openApp(node)
        shot(app, "Home, unnamed")
        app.openPrimary()
        let title = app.descendants(matching: .any)["chat.title"]
        XCTAssertTrue(title.waitForExistence(timeout: 10))
        XCTAssertEqual(title.label, "Invincible")
        shot(app, "The chat, unnamed")
        try node.name("Argus")
        // On the chat, as it stands.
        let named = Date(), end = Date().addingTimeInterval(20)
        while title.label != "Argus", Date() < end { settle(0.2) }
        XCTAssertEqual(title.label, "Argus", "Named otherwise, the chat's bar says the old name")
        print("NAME said on the chat \(Int(Date().timeIntervalSince(named) * 1000)) ms after its node named it")
        settle(1)
        shot(app, "The chat, named Argus")
        app.home()
        let row = app.homeRow("home.primary")
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.label.contains("Argus"), "Home's row says: \(row.label)")
        shot(app, "Home, named Argus")
    }

    @MainActor private func shot(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
