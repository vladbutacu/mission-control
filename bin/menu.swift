import AppKit
import Carbon

private let shortcutNames = ["Off", "⌃⌥Space", "⌃⌥M", "⌃⌥S"]
private let keyCodes = [0, kVK_Space, kVK_ANSI_M, kVK_ANSI_S]

private final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let decisions = NSMenuItem()
    private let defaults = UserDefaults(suiteName: "io.github.vladbutacu.mission-control.menu")!
    private let shortcuts = ShortcutBindings<EventHotKeyRef>(register: { index, action in
        var hotKey: EventHotKeyRef?
        let key = EventHotKeyID(signature: 0x4D434D4E, id: action.rawValue)
        let result = RegisterEventHotKey(UInt32(keyCodes[index]), UInt32(controlKey | optionKey), key,
            GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &hotKey)
        return result == noErr ? hotKey : nil
    }, unregister: { UnregisterEventHotKey($0) })
    private var loading = false
    private var lastSuccess: Date?
    private var timer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.title = "MC …"
        item.button?.setAccessibilityLabel("Mission Control")
        menu.delegate = self
        let sam = menu.addItem(withTitle: "Open Sam", action: #selector(openSam), keyEquivalent: "s")
        sam.target = self
        decisions.title = "Needs you · Checking…"
        decisions.target = self
        decisions.action = #selector(openHome)
        decisions.keyEquivalent = "h"
        menu.addItem(decisions)
        menu.addItem(withTitle: "Quick capture…", action: #selector(capture), keyEquivalent: "n").target = self
        menu.addItem(.separator())
        for action in ShortcutAction.allCases {
            let shortcut = menu.addItem(withTitle: action.title, action: nil, keyEquivalent: "")
            let choices = NSMenu()
            for (index, label) in shortcutNames.enumerated() {
                let option = choices.addItem(withTitle: label, action: #selector(changeShortcut(_:)), keyEquivalent: "")
                option.target = self
                option.tag = index
                option.representedObject = action.rawValue
            }
            shortcut.submenu = choices
        }
        menu.addItem(withTitle: "Quit menu", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let context = context, let event = event else { return OSStatus(eventNotHandledErr) }
            var key = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr,
                  key.signature == 0x4D434D4E else { return OSStatus(eventNotHandledErr) }
            let controller = Unmanaged<MenuController>.fromOpaque(context).takeUnretainedValue()
            return dispatchShortcut(key.id, sam: { controller.openSam() }, decisions: { controller.openHome() })
                ? noErr : OSStatus(eventNotHandledErr)
        }, 1, &event, Unmanaged.passUnretained(self).toOpaque(), nil)
        for action in ShortcutAction.allCases { register(defaults.integer(forKey: action.preference), action: action) }
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        shortcuts.removeAll()
    }

    func menuWillOpen(_ menu: NSMenu) {
        if let lastSuccess, Date().timeIntervalSince(lastSuccess) > 90 { display(nil) }
        refresh()
    }

    private func register(_ index: Int, action: ShortcutAction) {
        guard keyCodes.indices.contains(index) else { return }
        if !shortcuts.set(action, to: index) {
            alert("\(action.title) unavailable. Choose a different shortcut.")
        } else {
            defaults.set(index, forKey: action.preference)
        }
        for option in menu.item(withTitle: action.title)?.submenu?.items ?? [] {
            option.state = option.tag == shortcuts.selection(action) ? .on : .off
        }
    }

    @objc private func changeShortcut(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? UInt32, let action = ShortcutAction(rawValue: raw) else { return }
        register(sender.tag, action: action)
    }
    @objc private func openSam() { launch("sam") }
    @objc private func openHome() { launch("needs-you") }
    @objc private func capture() { launch("capture") }

    private func alert(_ message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let dialog = NSAlert()
        dialog.messageText = message
        dialog.runModal()
    }

    private func display(_ value: String?) {
        if value == "pending-incomplete" {
            item.button?.title = "MC •"
            decisions.title = "Needs you · Pending (incomplete)"
        } else if value == "pending" || value == "clear" {
            lastSuccess = Date()
            item.button?.title = value == "pending" ? "MC •" : "MC"
            decisions.title = value == "pending" ? "Needs you · Pending" : "Needs you · All clear"
        } else if value == "upgrade" {
            item.button?.title = "MC ?"
            decisions.title = "Needs you · Restart Mission Control"
        } else {
            item.button?.title = "MC ?"
            decisions.title = value == "offline" || (value == nil && lastSuccess == nil) ? "Needs you · Offline" : "Needs you · Stale"
        }
        item.button?.toolTip = decisions.title
        #if MENU_DISPLAY_TEST
        if CommandLine.arguments.count == 4 {
            let snapshot = ["title": decisions.title, "tooltip": item.button?.toolTip ?? ""]
            if let data = try? JSONSerialization.data(withJSONObject: snapshot) {
                try? data.write(to: URL(fileURLWithPath: CommandLine.arguments[3]), options: .atomic)
            }
        }
        #endif
    }

    #if MENU_DISPLAY_TEST
    func verifyDisplay(_ value: String?, title: String, tooltip: String) {
        display(value)
        precondition(decisions.title == title, "Unexpected menu title: \(decisions.title)")
        precondition(item.button?.toolTip == tooltip, "Unexpected status item tooltip")
    }
    #endif

    private func refresh() {
        guard !loading else { return }
        loading = true
        launch("menu-status")
    }

    private func launch(_ action: String) {
        DispatchQueue.global(qos: .utility).async {
            let process = Process()
            process.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
            process.arguments = [CommandLine.arguments[2], "app", action]
            let pipe = Pipe()
            process.standardOutput = action == "menu-status" ? pipe : FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
            var value: String?
            do {
                try process.run()
                let deadline = Date().addingTimeInterval(action == "menu-status" ? 12 : 45)
                while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
                if process.isRunning { process.terminate() }
                else if process.terminationStatus == 0 {
                    value = action == "menu-status"
                        ? String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
                        : "opened"
                }
            } catch {}
            let result = value
            DispatchQueue.main.async {
                if action == "menu-status" {
                    self.loading = false
                    self.display(result)
                } else if result == nil { self.alert("Could not open Mission Control. Check the service and try again.") }
            }
        }
    }
}

@main
private enum Main {
    static func main() {
        #if MENU_DISPLAY_TEST
        if CommandLine.arguments.count == 1 {
            _ = NSApplication.shared
            let controller = MenuController()
            controller.verifyDisplay("upgrade", title: "Needs you · Restart Mission Control", tooltip: "Needs you · Restart Mission Control")
            controller.verifyDisplay("pending", title: "Needs you · Pending", tooltip: "Needs you · Pending")
            controller.verifyDisplay("clear", title: "Needs you · All clear", tooltip: "Needs you · All clear")
            return
        }
        guard CommandLine.arguments.count == 4 else { exit(64) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let controller = MenuController()
        app.delegate = controller
        app.run()
        #else
        guard CommandLine.arguments.count == 3 else { exit(64) }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let controller = MenuController()
        app.delegate = controller
        app.run()
        #endif
    }
}
