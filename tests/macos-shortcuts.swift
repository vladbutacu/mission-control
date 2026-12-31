import Foundation

var registered: [Int] = []
var released: [Int] = []
var failures: Set<Int> = []
let shortcuts = ShortcutBindings<Int>(register: { key, _ in
    registered.append(key)
    return failures.contains(key) ? nil : key
}, unregister: { released.append($0) })

func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fatalError(message) }
}

var actions: [String] = []
check(dispatchShortcut(1, sam: { actions.append("sam") }, decisions: { actions.append("needs-you") }), "Sam dispatch")
check(dispatchShortcut(2, sam: { actions.append("sam") }, decisions: { actions.append("needs-you") }), "Needs you dispatch")
check(!dispatchShortcut(99, sam: { actions.append("sam") }, decisions: { actions.append("needs-you") }), "unknown shortcut")
check(actions == ["sam", "needs-you"], "shortcut destinations")

check(shortcuts.set(.sam, to: 1), "Sam registration")
check(shortcuts.set(.decisions, to: 2), "Needs you registration")
check(!shortcuts.set(.decisions, to: 1), "internal collision")
check(shortcuts.selection(.decisions) == 2 && released.isEmpty, "collision preserves binding")
failures.insert(3)
check(!shortcuts.set(.sam, to: 3), "external conflict")
check(shortcuts.selection(.sam) == 1 && released.isEmpty, "failure preserves binding")
check(shortcuts.set(.sam, to: 0), "disable Sam")
check(released == [1] && shortcuts.selection(.decisions) == 2, "independent release")
shortcuts.removeAll()
check(released == [1, 2], "termination releases remaining binding")
