import AppKit
import Carbon

private let shortcutNames = ["Off", "⌃⌥Space", "⌃⌥M", "⌃⌥S"]
private let keyCodes = [0, kVK_Space, kVK_ANSI_M, kVK_ANSI_S]

private final class MenuController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let decisions = NSMenuItem()
    private let defaults = UserDefaults(suiteName: "io.github.vladbutacu.mission-control.menu")!
    private var hotKey: EventHotKeyRef?
    private var selection = 0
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
        let shortcut = menu.addItem(withTitle: "Sam shortcut", action: nil, keyEquivalent: "")
        let choices = NSMenu()
        for (index, label) in shortcutNames.enumerated() {
            let option = choices.addItem(withTitle: label, action: #selector(changeShortcut(_:)), keyEquivalent: "")
            option.target = self
            option.tag = index
        }
        shortcut.submenu = choices
        menu.addItem(withTitle: "Quit menu", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.menu = menu
        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let context = context, let event = event else { return OSStatus(eventNotHandledErr) }
            var key = EventHotKeyID()
            guard GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                                    nil, MemoryLayout<EventHotKeyID>.size, nil, &key) == noErr,
                  key.signature == 0x4D434D4E else { return OSStatus(eventNotHandledErr) }
            Unmanaged<MenuController>.fromOpaque(context).takeUnretainedValue().openSam()
            return noErr
        }, 1, &event, Unmanaged.passUnretained(self).toOpaque(), nil)
        register(0)
        register(defaults.integer(forKey: "shortcut"))
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        if let hotKey { UnregisterEventHotKey(hotKey) }
    }

    func menuWillOpen(_ menu: NSMenu) {
        if let lastSuccess, Date().timeIntervalSince(lastSuccess) > 90 { display(nil) }
        refresh()
    }

    private func register(_ index: Int) {
        guard keyCodes.indices.contains(index) else { return }
        var replacement: EventHotKeyRef?
        if index != selection {
            if index != 0 {
                let key = EventHotKeyID(signature: 0x4D434D4E, id: UInt32(index))
                let result = RegisterEventHotKey(UInt32(keyCodes[index]), UInt32(controlKey | optionKey), key,
                    GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &replacement)
                if result != noErr {
                    alert("Shortcut unavailable. Choose a different shortcut.")
                    return
                }
            }
            if let hotKey { UnregisterEventHotKey(hotKey) }
            hotKey = replacement
            selection = index
            defaults.set(index, forKey: "shortcut")
        }
        for option in menu.item(withTitle: "Sam shortcut")?.submenu?.items ?? [] {
            option.state = option.tag == selection ? .on : .off
        }
    }

    @objc private func changeShortcut(_ sender: NSMenuItem) { register(sender.tag) }
    @objc private func openSam() { launch("sam") }
    @objc private func openHome() { launch("open") }
    @objc private func capture() { launch("capture") }

    private func alert(_ message: String) {
        NSApp.activate(ignoringOtherApps: true)
        let dialog = NSAlert()
        dialog.messageText = message
        dialog.runModal()
    }

    private func display(_ value: String?) {
        if value == "pending" || value == "clear" {
            lastSuccess = Date()
            item.button?.title = value == "pending" ? "MC •" : "MC"
            decisions.title = value == "pending" ? "Needs you · Pending" : "Needs you · All clear"
        } else {
            item.button?.title = "MC ?"
            decisions.title = value == "offline" || (value == nil && lastSuccess == nil) ? "Needs you · Offline" : "Needs you · Stale"
        }
        item.button?.toolTip = decisions.title
    }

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

guard CommandLine.arguments.count == 3 else { exit(64) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let controller = MenuController()
app.delegate = controller
app.run()
