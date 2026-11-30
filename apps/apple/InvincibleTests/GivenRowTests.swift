#if os(iOS)
import SwiftUI
import Testing
import UIKit
@testable import Invincible

/// No layout shift as the tasks a chat gave come: a row in waiting is as tall as the row it becomes, at every text size,
/// whatever that row says (each of the vectors' rows; one with more words than fit).
@MainActor
struct GivenRowTests {
    private func height(_ row: TasksGiven.Row?, _ size: DynamicTypeSize, width: CGFloat) -> CGFloat {
        UIHostingController(rootView: GivenRow(row: row).environment(\.dynamicTypeSize, size)).sizeThatFits(in: CGSize(width: width, height: 4000)).height
    }

    @Test(arguments: [DynamicTypeSize.xSmall, .large, .xxxLarge, .accessibility1, .accessibility3, .accessibility5])
    func aRowInWaitingIsAsTallAsTheRowItBecomes(_ size: DynamicTypeSize) {
        let g = TasksGivenTests.vectors.given
        var rows = g.rows.flatMap { TasksGiven.rows($0.ids, tasks: g.team.tasks, agents: g.team.agents, removed: g.team.removed ?? []) }
        #expect(rows.count >= 8)
        let long = String(repeating: "It reopens the last workspace you had open at startup. ", count: 4)
        rows.append(.init(id: "long", assignee: "ada", name: "A name of an agent that runs on and on", avatar: nil, shipped: "Pull request #12800", line: long, end: "1h 30m", tone: .failed, verdict: "Failed · gate 2"))
        for width in [CGFloat(288), 338, 640] {
            let waiting = height(nil, size, width: width)
            #expect(waiting >= GivenCard.rowHeight)
            for row in rows { #expect(height(row, size, width: width) == waiting, "\(size) at \(width) pt, \(row.id): \(height(row, size, width: width)) against \(waiting) in waiting") }
        }
    }
}
#endif
