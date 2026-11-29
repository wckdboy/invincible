#if os(iOS)
import SwiftUI
import VisionKit

/// The camera reading a QR code for joining (VisionKit's DataScanner): an invite, or a node's Quick Connect link, as core's
/// parser reads them. The first such code is handed over and the sheet closes; any other is said to be none, and the
/// camera reads on. Only where the device can (`canScan`: never a simulator, never the Mac).
struct ScanSheet: View {
    let take: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var said: String?

    /// This device reads QR codes with its camera.
    static var canScan: Bool { DataScannerViewController.isSupported }

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isAvailable {
                    QRReader { text in
                        guard ConnectLink.parse(text)?.joins == true else {
                            said = "That code isn't an Invincible invite or Quick Connect link."
                            return false
                        }
                        take(text)
                        dismiss()
                        return true
                    }
                    .ignoresSafeArea(edges: .bottom)
                } else {
                    ContentUnavailableView("The camera isn't on for Invincible", systemImage: "camera", description: Text("Turn on Camera for Invincible in Settings, or paste the link instead."))
                }
            }
            .overlay(alignment: .bottom) {
                Text(said ?? "Point the camera at the code your node or another of your devices shows.")
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                    .padding(Space.s3)
                    .frame(maxWidth: .infinity)
                    .background(.regularMaterial, in: .rect(cornerRadius: Metrics.cardRadius, style: .continuous))
                    .padding(Metrics.margin)
                    .accessibilityIdentifier("scan.said")
            }
            .navigationTitle("Scan a code")
            .inlineTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
        }
    }
}

/// VisionKit's scanner, for QR codes alone: `found` says whether it took the code (and then the camera stops).
private struct QRReader: UIViewControllerRepresentable {
    let found: (String) -> Bool

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, recognizesMultipleItems: false, isHighFrameRateTrackingEnabled: false, isPinchToZoomEnabled: true, isGuidanceEnabled: true, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        context.coordinator.found = found
        if !scanner.isScanning, !context.coordinator.done { try? scanner.startScanning() }
    }

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var found: (String) -> Bool
        var done = false

        init(found: @escaping (String) -> Bool) { self.found = found }

        func dataScanner(_ scanner: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
            for item in added {
                guard !done, case .barcode(let code) = item, let text = code.payloadStringValue else { continue }
                if found(text) {
                    done = true
                    scanner.stopScanning()
                    return
                }
            }
        }
    }
}
#endif
