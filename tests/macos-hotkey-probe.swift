import Carbon
import Foundation

guard CommandLine.arguments.count == 2, let index = Int(CommandLine.arguments[1]),
      (1...3).contains(index) else { exit(64) }
let keys = [0, kVK_Space, kVK_ANSI_M, kVK_ANSI_S]
var handle: EventHotKeyRef?
let key = EventHotKeyID(signature: 0x4D435450, id: 1)
let result = RegisterEventHotKey(UInt32(keys[index]), UInt32(controlKey | optionKey), key,
    GetApplicationEventTarget(), OptionBits(kEventHotKeyExclusive), &handle)
if result == noErr, let handle {
    UnregisterEventHotKey(handle)
    exit(0)
}
exit(1)
