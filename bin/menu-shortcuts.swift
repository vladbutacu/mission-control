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
