import ApplicationServices
import Foundation

guard CommandLine.arguments.count == 3, let pid = Int32(CommandLine.arguments[1]) else { exit(64) }
guard AXIsProcessTrusted() else {
    fputs("Accessibility permission is unavailable for native companion inspection.\n", stderr)
    exit(2)
}

let expected = CommandLine.arguments[2].split(separator: "|").map(String.init)
let application = AXUIElementCreateApplication(pid)
var visited = 0

func containsExpected(_ element: AXUIElement, depth: Int) -> Bool {
    guard depth < 12, visited < 2000 else { return false }
    visited += 1
    for attribute in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXValueAttribute] {
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
           let text = value as? String, expected.contains(where: text.contains) { return true }
    }
    for attribute in [kAXChildrenAttribute, kAXExtrasMenuBarAttribute, kAXMenuBarAttribute] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success,
              let value else { continue }
        if CFGetTypeID(value) == AXUIElementGetTypeID() {
            if containsExpected(value as! AXUIElement, depth: depth + 1) { return true }
        } else if let children = value as? [AXUIElement] {
            for child in children where containsExpected(child, depth: depth + 1) { return true }
        }
    }
    return false
}

exit(containsExpected(application, depth: 0) ? 0 : 1)
