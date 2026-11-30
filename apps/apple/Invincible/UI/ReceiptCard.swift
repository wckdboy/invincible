import SwiftUI

/// A receipt (DESIGN.md "The receipt", Core/Receipts.swift): after a ship or an approval, one card saying what was done,
/// by whom, with what proof and at what cost. Filled one step off the page, never outlined; red only where it failed; its
/// rows' labels eyebrows and their values in the second ink (a machine value in mono). Nothing in it moves. In a task's
/// thread under its proof line (a ship), and in Needs you's recent decisions (an approval sent, or failed).
struct ReceiptCard: View {
    let receipt: Receipts.Receipt
    /// All of what came back, a tap away inside it (an approval's receipt).
    var whole: String? = nil
    @State private var wholeOpen = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            HStack(spacing: Space.s2) {
                Image(systemName: symbol).font(.footnote.weight(.semibold)).accessibilityHidden(true)
                Text(receipt.title).font(Typeset.row)
            }
            .foregroundStyle(receipt.passed ? AnyShapeStyle(.primary) : AnyShapeStyle(Color.danger))
            .accessibilityAddTraits(.isHeader)
            if let line = receipt.line {
                Text(line).font(.footnote).fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: Space.s1) {
                ForEach(receipt.rows, id: \.label) { row in
                    let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: Space.line)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: Space.s2))
                    layout {
                        Eyebrow(row.label).frame(width: typeSize.isAccessibilitySize ? nil : 84, alignment: .leading)
                        Text(row.value)
                            .font(row.tech ? .footnote.monospaced() : .footnote)
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            if let whole, !whole.isEmpty {
                Button { wholeOpen.toggle() } label: {
                    HStack(spacing: Space.s1) {
                        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(wholeOpen ? 90 : 0))
                        Text("Its whole receipt")
                    }
                    .font(.footnote.weight(.semibold))
                    .frame(minHeight: Metrics.touch)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityValue(wholeOpen ? "Shown" : "Folded")
                if wholeOpen {
                    Text(whole).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                }
            }
            if let link = receipt.link, let url = URL(string: link.url) {
                Link(destination: url) { Label(link.text, systemImage: "arrow.up.right") }
                    .font(.footnote.weight(.semibold))
                    .frame(minHeight: Metrics.touch)
                    .accessibilityIdentifier("receipt.link")
            }
        }
        .padding(.horizontal, Space.s4)
        .padding(.vertical, Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.fill.tertiary, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("receipt")
    }

    /// Its mark: a pull request's, a branch's, a message sent, or what failed.
    private var symbol: String {
        if !receipt.passed { return "exclamationmark.triangle" }
        if receipt.title.hasPrefix("Sent:") { return "arrow.triangle.branch" }
        if receipt.title == "Sent" { return "paperplane" }
        return "arrow.triangle.pull"
    }
}
