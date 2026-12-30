import Carbon
import Foundation

let keys = [0, kVK_Space, kVK_ANSI_M, kVK_ANSI_S]
func register(_ index: Int, _ id: UInt32) -> EventHotKeyRef? {
    var handle: EventHotKeyRef?
    let key = EventHotKeyID(signature: 0x4D435453, id: id)
    let status = RegisterEventHotKey(UInt32(keys[index]), UInt32(controlKey | optionKey), key,
        GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &handle)
    return status == noErr ? handle : nil
}
func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() { fatalError(message) }
}

if CommandLine.arguments.contains("hold") {
    guard let handle = register(1, 10) else { exit(1) }
    FileHandle.standardOutput.write(Data([1]))
    _ = FileHandle.standardInput.readData(ofLength: 1)
    UnregisterEventHotKey(handle)
    exit(0)
}

let holder = Process()
holder.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
holder.arguments = ["hold"]
let ready = Pipe()
let stop = Pipe()
holder.standardOutput = ready
holder.standardInput = stop
try holder.run()
defer {
    try? stop.fileHandleForWriting.close()
    if holder.isRunning { holder.terminate() }
    holder.waitUntilExit()
}
check(ready.fileHandleForReading.readData(ofLength: 1) == Data([1]), "holder did not register")
let bindings = ShortcutBindings<EventHotKeyRef>(register: { index, action in
    register(index, action.rawValue)
}, unregister: { UnregisterEventHotKey($0) })
check(bindings.set(.sam, to: 2), "register Sam")
check(bindings.set(.decisions, to: 3), "register Needs you")
check(!bindings.set(.sam, to: 1), "external conflict must fail")
check(bindings.selection(.sam) == 2 && bindings.selection(.decisions) == 3, "conflict must preserve both bindings")
check(bindings.set(.sam, to: 0), "disable Sam")
guard let released = register(2, 20) else { fatalError("disabled binding was not released") }
UnregisterEventHotKey(released)
check(bindings.selection(.decisions) == 3, "disabling Sam must preserve Needs you")
bindings.removeAll()
guard let remaining = register(3, 21) else { fatalError("termination did not release Needs you") }
UnregisterEventHotKey(remaining)
print("Native shortcut conflict and release verified")
