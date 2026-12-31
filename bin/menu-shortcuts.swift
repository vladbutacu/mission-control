import Foundation

enum ShortcutAction: UInt32, CaseIterable {
    case sam = 1
    case decisions = 2

    var preference: String { self == .sam ? "shortcut" : "decisionsShortcut" }
    var title: String { self == .sam ? "Sam shortcut" : "Needs you shortcut" }
}

func dispatchShortcut(_ id: UInt32, sam: () -> Void, decisions: () -> Void) -> Bool {
    switch ShortcutAction(rawValue: id) {
    case .sam: sam()
    case .decisions: decisions()
    case nil: return false
    }
    return true
}

final class ShortcutBindings<Handle> {
    private var selections: [ShortcutAction: Int] = [:]
    private var handles: [ShortcutAction: Handle] = [:]
    private let register: (Int, ShortcutAction) -> Handle?
    private let unregister: (Handle) -> Void

    init(register: @escaping (Int, ShortcutAction) -> Handle?, unregister: @escaping (Handle) -> Void) {
        self.register = register
        self.unregister = unregister
    }

    func selection(_ action: ShortcutAction) -> Int { selections[action] ?? 0 }

    func set(_ action: ShortcutAction, to index: Int) -> Bool {
        if selection(action) == index { return true }
        if index != 0 && ShortcutAction.allCases.contains(where: { $0 != action && selection($0) == index }) { return false }
        var replacement: Handle?
        if index != 0 {
            guard let handle = register(index, action) else { return false }
            replacement = handle
        }
        if let old = handles.removeValue(forKey: action) { unregister(old) }
        handles[action] = replacement
        selections[action] = index
        return true
    }

    func removeAll() {
        for handle in handles.values { unregister(handle) }
        handles.removeAll()
        selections.removeAll()
    }
}

struct MenuShortcutRequest: Decodable {
    let shortcut: String?
    let value: Int?
    let expected: Int?
    let expiresAt: Double
    let pid: Int32?
}

final class MenuShortcutChannel {
    private let directory: URL
    private let files = FileManager.default

    init(directory: URL) { self.directory = directory }

    func prepare() -> Bool {
        do {
            if !files.fileExists(atPath: directory.path) {
                try files.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            }
            let attributes = try files.attributesOfItem(atPath: directory.path)
            return attributes[.type] as? FileAttributeType == .typeDirectory &&
                ((attributes[.posixPermissions] as? NSNumber)?.intValue ?? 0o777) & 0o077 == 0 &&
                (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid()
        } catch { return false }
    }

    func publish(_ shortcuts: [String: Int], pid: Int32) {
        guard let data = try? JSONSerialization.data(withJSONObject: ["shortcuts": shortcuts, "pid": Int(pid)] as [String: Any]) else { return }
        try? data.write(to: directory.appendingPathComponent("state.json"), options: .atomic)
    }

    func observe(_ handler: @escaping () -> Void) -> DispatchSourceFileSystemObject? {
        let descriptor = open(directory.path, O_EVTONLY)
        guard descriptor >= 0 else { return nil }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: descriptor, eventMask: [.write, .rename, .delete], queue: .main)
        source.setEventHandler(handler: handler)
        source.setCancelHandler { close(descriptor) }
        source.resume()
        handler()
        return source
    }

    func process(_ apply: (String, Int) -> Bool, selections: () -> [String: Int]) {
        guard let names = try? files.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasSuffix(".request") {
            let id = String(name.dropLast(".request".count))
            guard UUID(uuidString: id) != nil else { continue }
            let request = directory.appendingPathComponent(name)
            let response = directory.appendingPathComponent(id + ".response")
            defer { try? files.removeItem(at: request) }
            guard let data = try? Data(contentsOf: request),
                  let input = try? JSONDecoder().decode(MenuShortcutRequest.self, from: data),
                  input.expiresAt >= Date().timeIntervalSince1970 * 1000,
                  input.pid == ProcessInfo.processInfo.processIdentifier else { continue }
            var error: String?
            if let action = input.shortcut, let value = input.value {
                if !["sam", "decisions"].contains(action) || !(0...3).contains(value) ||
                    input.expected.map({ (0...3).contains($0) }) != true {
                    error = "Invalid shortcut."
                } else if selections()[action] != input.expected && selections()[action] != value {
                    error = "The shortcut changed. Reopen the editor to use the current selection."
                } else if !apply(action, value) {
                    error = "Shortcut unavailable. Choose a different shortcut."
                }
            } else if input.shortcut != nil || input.value != nil || input.expected != nil {
                error = "Invalid shortcut."
            }
            var result: [String: Any] = ["shortcuts": selections()]
            if let error { result["error"] = error }
            if let data = try? JSONSerialization.data(withJSONObject: result) {
                try? data.write(to: response, options: .atomic)
            }
        }
    }
}
