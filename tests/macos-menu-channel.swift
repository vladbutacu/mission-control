import Foundation

let directory = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent("control")
let channel = MenuShortcutChannel(directory: directory)
precondition(channel.prepare())
precondition(channel.prepare())

let bindings = ShortcutBindings<Int>(register: { index, _ in index == 1 ? nil : index }, unregister: { _ in })
let pid = ProcessInfo.processInfo.processIdentifier
func selections() -> [String: Int] {
    ["sam": bindings.selection(.sam), "decisions": bindings.selection(.decisions)]
}
func apply(_ name: String, _ value: Int) -> Bool {
    guard let action = ShortcutAction.allCases.first(where: { $0 == .sam ? name == "sam" : name == "decisions" }) else { return false }
    return bindings.set(action, to: value)
}
func request(_ action: String, _ value: Int, pid target: Int32, expires: Double) -> URL {
    let base = directory.appendingPathComponent(UUID().uuidString)
    let data = try! JSONSerialization.data(withJSONObject: ["shortcut": action, "value": value, "expected": selections()[action] ?? 0, "pid": target, "expiresAt": expires])
    try! data.write(to: base.appendingPathExtension("request"), options: .atomic)
    return base.appendingPathExtension("response")
}
func response(_ url: URL) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
}
let future = Date().timeIntervalSince1970 * 1000 + 5000
let first = request("sam", 2, pid: pid, expires: future)
channel.process(apply, selections: selections)
precondition((response(first)?["shortcuts"] as? [String: Int])?["sam"] == 2)
let second = request("decisions", 3, pid: pid, expires: future)
channel.process(apply, selections: selections)
precondition((response(second)?["shortcuts"] as? [String: Int])?["decisions"] == 3)
for value in [1, 3] {
    let rejected = request("sam", value, pid: pid, expires: future)
    channel.process(apply, selections: selections)
    precondition(response(rejected)?["error"] != nil && bindings.selection(.sam) == 2)
}
let stale = request("sam", 0, pid: pid, expires: 0)
let previous = request("sam", 0, pid: pid + 1, expires: future)
channel.process(apply, selections: selections)
precondition(response(stale) == nil && response(previous) == nil && bindings.selection(.sam) == 2)
channel.publish(selections(), pid: pid)
let restarted = MenuShortcutChannel(directory: directory)
precondition(restarted.prepare())
let state = try! JSONSerialization.jsonObject(with: Data(contentsOf: directory.appendingPathComponent("state.json"))) as! [String: Any]
precondition(state["shortcuts"] as? [String: Int] == ["sam": 2, "decisions": 3])
let off = request("sam", 0, pid: pid, expires: future)
restarted.process(apply, selections: selections)
precondition((response(off)?["shortcuts"] as? [String: Int])?["sam"] == 0)

let conflicting = request("sam", 3, pid: pid, expires: future)
_ = bindings.set(.sam, to: 2)
channel.process(apply, selections: selections)
precondition(response(conflicting)?["error"] != nil && bindings.selection(.sam) == 2)
