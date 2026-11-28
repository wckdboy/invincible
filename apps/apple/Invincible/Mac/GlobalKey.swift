#if os(macOS)
import AppKit
import Carbon.HIToolbox
import SwiftUI

/*
 * A key that brings your agent from anywhere on the Mac (the lead, 28 November 2026): the main window in front, on your
 * agent's conversation, its message box taking the keys. ⇧⌘Space unless you choose another (Settings ▸ General). It was
 * free on the owner's Mac as read that day: Spotlight has ⌘Space, Finder's search ⌥⌘Space, the input sources ⌃Space and
 * ⌃⌥Space (the owner types Danish), ChatGPT ⌃Space and ⌥⇧1, Rectangle ⌃⌥ with letters and arrows, and T3 Code none. An
 * app that already holds the key chosen is said, so another can be chosen.
 */
@MainActor @Observable final class GlobalKey {
    static let shared = GlobalKey()

    struct Combo: Codable, Equatable, Sendable {
        /// The key, as a virtual key code (Carbon's kVK_…).
        var key: UInt32
        /// Its modifiers, as Carbon's: cmdKey, shiftKey, optionKey, controlKey.
        var modifiers: UInt32
    }

    nonisolated static let standard = Combo(key: UInt32(kVK_Space), modifiers: UInt32(cmdKey | shiftKey))
    private static let savedKey = "sh.invincible.bot.mac.global-key"
    private static let offKey = "sh.invincible.bot.mac.global-key-off"

    /// The key now; nil: turned off.
    private(set) var combo: Combo?
    /// Why it doesn't work, in words (another app holds it); nil: it works, or it's off.
    private(set) var problem: String?
    /// A new key is being chosen: the old one is let go meanwhile, so pressing it chooses it again.
    private(set) var choosing = false
    /// What the key does (the app's: MacApp.summon).
    @ObservationIgnored var action: (@MainActor () -> Void)?
    @ObservationIgnored private var hotKey: EventHotKeyRef?
    @ObservationIgnored private var handler: EventHandlerRef?
    @ObservationIgnored private var monitor: Any?
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        combo = Self.saved(in: defaults)
    }

    static func saved(in defaults: UserDefaults) -> Combo? {
        if defaults.bool(forKey: offKey) { return nil }
        return defaults.data(forKey: savedKey).flatMap { try? JSONDecoder().decode(Combo.self, from: $0) } ?? standard
    }

    /// A new key (nil: off), kept for the next launch, and registered at once.
    func set(_ next: Combo?) {
        keep(next)
        register()
    }

    /// A new key kept for the next launch, not yet registered (set registers it).
    func keep(_ next: Combo?) {
        combo = next
        if let next {
            defaults.set(try? JSONEncoder().encode(next), forKey: Self.savedKey)
            defaults.set(false, forKey: Self.offKey)
        } else {
            defaults.set(true, forKey: Self.offKey)
        }
    }

    /// Registers the key with the system (again), or says why it can't be had.
    func register() {
        if let hotKey { UnregisterEventHotKey(hotKey) }
        hotKey = nil
        problem = nil
        guard let combo, !choosing else { return }
        if handler == nil {
            var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
                Task { @MainActor in GlobalKey.shared.action?() }
                return noErr
            }, 1, &pressed, nil, &handler)
        }
        var ref: EventHotKeyRef?
        let status = RegisterEventHotKey(combo.key, combo.modifiers, EventHotKeyID(signature: OSType(0x494E_5643), id: 1), GetApplicationEventTarget(), 0, &ref)
        if status == noErr {
            hotKey = ref
        } else {
            problem = status == eventHotKeyExistsErr
                ? "Another app already uses \(Self.words(combo)). Choose another key."
                : "macOS didn't take \(Self.words(combo)) (\(status)). Choose another key."
        }
    }

    /// Choosing a new key: the next key pressed with ⌘, ⌃ or ⌥ is it; Esc keeps the old one.
    func choose() {
        guard !choosing else { return }
        choosing = true
        register()
        // (Every key goes to choosing while it lasts, none to what has the keys.)
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let escape = event.keyCode == UInt16(kVK_Escape)
            let next = GlobalKey.combo(of: event)
            MainActor.assumeIsolated {
                guard let self else { return }
                if escape {
                    self.stopChoosing()
                } else if let next {
                    self.stopChoosing()
                    self.set(next)
                }
            }
            return nil
        }
    }

    func stopChoosing() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        choosing = false
        register()
    }

    /// A key pressed, as a combo: only with ⌘, ⌃ or ⌥ (with ⇧ alone, or nothing, it would take your typing).
    nonisolated static func combo(of event: NSEvent) -> Combo? {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard !flags.isDisjoint(with: [.command, .control, .option]) else { return nil }
        var carbon = 0
        if flags.contains(.command) { carbon |= cmdKey }
        if flags.contains(.shift) { carbon |= shiftKey }
        if flags.contains(.option) { carbon |= optionKey }
        if flags.contains(.control) { carbon |= controlKey }
        return Combo(key: UInt32(event.keyCode), modifiers: UInt32(carbon))
    }

    /// The combo as a Mac menu writes it: ⌃⌥⇧⌘ then the key (⇧⌘Space).
    nonisolated static func words(_ combo: Combo) -> String {
        let m = Int(combo.modifiers)
        let marks = [(controlKey, "⌃"), (optionKey, "⌥"), (shiftKey, "⇧"), (cmdKey, "⌘")].compactMap { m & $0.0 != 0 ? $0.1 : nil }.joined()
        return marks + keyName(Int(combo.key))
    }

    nonisolated private static func keyName(_ code: Int) -> String {
        let named: [Int: String] = [
            kVK_Space: "Space", kVK_Return: "Return", kVK_Tab: "Tab", kVK_Delete: "Delete", kVK_ForwardDelete: "⌦", kVK_Escape: "Esc",
            kVK_LeftArrow: "←", kVK_RightArrow: "→", kVK_UpArrow: "↑", kVK_DownArrow: "↓", kVK_Home: "Home", kVK_End: "End",
            kVK_PageUp: "Page Up", kVK_PageDown: "Page Down",
            kVK_F1: "F1", kVK_F2: "F2", kVK_F3: "F3", kVK_F4: "F4", kVK_F5: "F5", kVK_F6: "F6", kVK_F7: "F7", kVK_F8: "F8",
            kVK_F9: "F9", kVK_F10: "F10", kVK_F11: "F11", kVK_F12: "F12",
        ]
        if let name = named[code] { return name }
        // The letter the key types on this Mac's keyboard (a Danish one's Æ, Ø and Å among them).
        return typed(code).map { $0.uppercased() } ?? "Key \(code)"
    }

    /// What a key types with no modifier on the current keyboard layout.
    nonisolated private static func typed(_ code: Int) -> String? {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        let layout = unsafeBitCast(pointer, to: CFData.self)
        guard let bytes = CFDataGetBytePtr(layout) else { return nil }
        var dead: UInt32 = 0
        var chars = [UniChar](repeating: 0, count: 4)
        var length = 0
        let status = bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { keyboard in
            UCKeyTranslate(keyboard, UInt16(code), UInt16(kUCKeyActionDisplay), 0, UInt32(LMGetKbdType()), OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, chars.count, &length, &chars)
        }
        guard status == noErr, length > 0 else { return nil }
        let text = String(utf16CodeUnits: chars, count: length).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : text
    }
}

/// Settings ▸ General: the key that brings your agent, which you can change or turn off.
struct GlobalKeySection: View {
    @Bindable var key: GlobalKey

    var body: some View {
        Section {
            LabeledContent("Bring \(Primary.name) from anywhere") {
                HStack(spacing: Space.s2) {
                    Button(key.choosing ? "Type the new key…" : key.combo.map(GlobalKey.words) ?? "Off") {
                        key.choosing ? key.stopChoosing() : key.choose()
                    }
                    .monospacedDigit()
                    .accessibilityHint("Then press the new key, with ⌘, ⌃ or ⌥. Esc keeps the one you have.")
                    if key.combo != nil {
                        Button("Turn Off") { key.set(nil) }
                    }
                    if key.combo != GlobalKey.standard {
                        Button("Use \(GlobalKey.words(GlobalKey.standard))") { key.set(GlobalKey.standard) }
                    }
                }
            }
            if let problem = key.problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color.danger)
            }
        } footer: {
            Text("Wherever you are on this Mac, it brings \(Primary.name)'s window to the front, on your conversation, ready for you to type.")
        }
    }
}
#endif
