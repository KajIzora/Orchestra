import Cocoa
import ApplicationServices

func getAXAttribute(element: AXUIElement, attribute: String) -> String {
    var value: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success {
        if let str = value as? String {
            return str
        }
        if let num = value as? NSNumber {
            return num.stringValue
        }
        if let _ = value {
            return "\(value!)"
        }
    }
    return "missing value"
}

func getAXUIElementChildren(element: AXUIElement) -> [AXUIElement] {
    var children: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &children) == .success {
        if let childrenArray = children as? [AXUIElement] {
            return childrenArray
        }
    }
    return []
}

func jsonEscape(_ s: String) -> String {
    var out = ""
    out.reserveCapacity(s.count + 2)
    for scalar in s.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out
}

// Element frame (screen coords) — only queried for --json, so the default text
// path performs no extra AX calls and its behavior stays unchanged.
func getFrame(element: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let p = posRef, let s = sizeRef,
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt),
          AXValueGetValue(s as! AXValue, .cgSize, &sz) else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func printUsage() {
    print("""
    Usage: ax_dump --app <bundleId|name> [options]

    Options:
      --app <id>           Bundle identifier, localized app name, or alias (cursor, chatgpt)
      --pid <pid>          Narrow --app to this exact live process id
      --title-suffix <s>   Match windows whose title ends with this suffix (default: first window)
      --app-scope          Capture every window in the application instead of selecting one
      --app-root           Capture from the application AX root (mutually exclusive with --app-scope)
      --max-depth <n>      UI tree depth to walk (default 28)
      --buttons-only       Capture AXButton elements only
      --all-roles          Capture every AX element role in the walked tree
      --ordered            Walk siblings in AX child order (for lifecycle ownership)
      --filter-role <r>    Capture only elements whose role equals this (exact)
      --filter-title <s>   Keep only elements whose title OR description contains s (case-insensitive)
      --json               Emit a JSON array of {role,title,description,value_preview,url,frame}
      --value-preview-max <n>
                           JSON-only value preview bound (default 120; max 16384)
      --level-indicator-details
                           Include value descriptions on JSON level indicators
      --raise              Raise the matching window before capture
      --help               Show this help
    """)
}

struct Options {
    var app = ""
    var pid: pid_t? = nil
    var titleSuffix = ""
    var appScope = false
    var appRoot = false
    var maxDepth = 28
    var buttonsOnly = false
    var allRoles = false
    var ordered = false
    var filterRole = ""
    var filterTitle = ""
    var json = false
    var valuePreviewMax = 120
    var levelIndicatorDetails = false
    var raise = false
    var help = false
}

func parseOptions(_ args: [String]) -> Options? {
    var opts = Options()
    var i = 1
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--help", "-h":
            opts.help = true
            return opts
        case "--app":
            i += 1
            guard i < args.count, !args[i].isEmpty else { return nil }
            opts.app = args[i]
        case "--pid":
            i += 1
            guard i < args.count, let pid = Int32(args[i]), pid > 0 else { return nil }
            opts.pid = pid
        case "--title-suffix":
            i += 1
            guard i < args.count else { return nil }
            opts.titleSuffix = args[i]
        case "--app-scope":
            opts.appScope = true
        case "--app-root":
            opts.appRoot = true
        case "--max-depth":
            i += 1
            guard i < args.count, let depth = Int(args[i]), depth > 0 else { return nil }
            opts.maxDepth = depth
        case "--buttons-only":
            opts.buttonsOnly = true
            opts.allRoles = false
        case "--all-roles", "--full-tree":
            opts.allRoles = true
            opts.buttonsOnly = false
        case "--ordered":
            opts.ordered = true
        case "--filter-role":
            i += 1
            guard i < args.count, !args[i].isEmpty else { return nil }
            opts.filterRole = args[i]
        case "--filter-title":
            i += 1
            guard i < args.count else { return nil }
            opts.filterTitle = args[i]
        case "--json":
            opts.json = true
        case "--value-preview-max":
            i += 1
            guard i < args.count,
                  let max = Int(args[i]), max > 0, max <= 16384 else { return nil }
            opts.valuePreviewMax = max
        case "--level-indicator-details":
            opts.levelIndicatorDetails = true
        case "--raise":
            opts.raise = true
        default:
            return nil
        }
        i += 1
    }
    return opts
}

func resolveAppSpec(_ appSpec: String) -> (bundleId: String?, localizedName: String?) {
    switch appSpec.lowercased() {
    case "cursor":
        return ("com.todesktop.230313mzl4w4u92", "Cursor")
    case "chatgpt", "chat-gpt":
        return ("com.openai.chat", "ChatGPT")
    default:
        if appSpec.contains(".") {
            return (appSpec, nil)
        }
        return (nil, appSpec)
    }
}

func appMatches(_ app: NSRunningApplication, spec: String) -> Bool {
    let resolved = resolveAppSpec(spec)
    if let bundleId = resolved.bundleId { return app.bundleIdentifier == bundleId }
    if let name = resolved.localizedName {
        return app.localizedName?.caseInsensitiveCompare(name) == .orderedSame
    }
    return app.localizedName?.caseInsensitiveCompare(spec) == .orderedSame
}

func findRunningApp(spec: String, pid: pid_t? = nil,
                    workspace: NSWorkspace) -> NSRunningApplication? {
    if let exactPid = pid {
        guard let app = NSRunningApplication(processIdentifier: exactPid),
              !app.isTerminated,
              appMatches(app, spec: spec) else { return nil }
        return app
    }
    let resolved = resolveAppSpec(spec)
    if let bundleId = resolved.bundleId,
       let app = workspace.runningApplications.first(where: { $0.bundleIdentifier == bundleId }) {
        return app
    }
    if let name = resolved.localizedName,
       let app = workspace.runningApplications.first(where: {
           $0.localizedName?.caseInsensitiveCompare(name) == .orderedSame
       }) {
        return app
    }
    if resolved.bundleId == nil, resolved.localizedName != nil {
        return workspace.runningApplications.first(where: {
            $0.localizedName?.caseInsensitiveCompare(spec) == .orderedSame
        })
    }
    return nil
}

let rawArgs = CommandLine.arguments
guard let opts = parseOptions(rawArgs) else {
    printUsage()
    exit(1)
}
if opts.help {
    printUsage()
    exit(0)
}
if opts.app.isEmpty {
    printUsage()
    exit(1)
}
if opts.appRoot && opts.appScope {
    printUsage()
    exit(1)
}

// --filter-role narrows capture to exactly that role (overriding the default
// role set / --buttons-only). With no new flags this reduces to the original
// selection, keeping the default text output byte-identical.
let selectedRoles: Set<String>? = !opts.filterRole.isEmpty
    ? [opts.filterRole]
    : (opts.allRoles ? nil : (opts.buttonsOnly ? ["AXButton"] : [
        "AXButton", "AXStaticText", "AXTextField", "AXTextArea", "AXCheckBox",
        "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXImage", "AXProgressIndicator"
    ]))

let workspace = NSWorkspace.shared
guard let targetApp = findRunningApp(spec: opts.app, pid: opts.pid, workspace: workspace) else {
    if opts.json {
        print("{\"error\": \"no_app\", \"app\": \"\(jsonEscape(opts.app))\", \"title_suffix\": \"\(jsonEscape(opts.titleSuffix))\"}")
    } else {
        print("ERROR|no_app|\(opts.app)|\(opts.titleSuffix)|")
    }
    exit(0)
}

let axApp = AXUIElementCreateApplication(targetApp.processIdentifier)
var windows: [AXUIElement] = []
if !opts.appRoot {
    var windowsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef) != .success {
        if opts.json {
            print("{\"error\": \"no_matching_window\", \"title_suffix\": \"\(jsonEscape(opts.titleSuffix))\"}")
        } else {
            print("ERROR|no_matching_window|\(opts.titleSuffix)|")
        }
        exit(0)
    }

    guard let observedWindows = windowsRef as? [AXUIElement], !observedWindows.isEmpty else {
        if opts.json {
            print("{\"error\": \"no_matching_window\", \"title_suffix\": \"\(jsonEscape(opts.titleSuffix))\"}")
        } else {
            print("ERROR|no_matching_window|\(opts.titleSuffix)|")
        }
        exit(0)
    }
    windows = observedWindows
}

var matchingWindows: [AXUIElement] = []
var matchingTitles: [String] = []

if opts.appRoot {
    matchingWindows = [axApp]
    matchingTitles = ["\(opts.app) (application root)"]
} else if opts.appScope {
    matchingWindows = windows
    matchingTitles = windows.map {
        getAXAttribute(element: $0, attribute: kAXTitleAttribute)
    }
} else if opts.titleSuffix.isEmpty {
    for win in windows {
        let title = getAXAttribute(element: win, attribute: kAXTitleAttribute)
        if !title.isEmpty && title != "missing value" {
            matchingWindows.append(win)
            matchingTitles.append(title)
            break
        }
    }
    if matchingWindows.isEmpty {
        matchingWindows.append(windows[0])
        matchingTitles.append(getAXAttribute(element: windows[0], attribute: kAXTitleAttribute))
    }
} else {
    for win in windows {
        let title = getAXAttribute(element: win, attribute: kAXTitleAttribute)
        if title.hasSuffix(opts.titleSuffix) {
            matchingWindows.append(win)
            matchingTitles.append(title)
        }
    }
}

if matchingWindows.isEmpty {
    let available = windows.compactMap { win -> String? in
        let title = getAXAttribute(element: win, attribute: kAXTitleAttribute)
        return title.isEmpty || title == "missing value" ? nil : title
    }
    let titlesJoined = available.joined(separator: "\t")
    if opts.json {
        let avail = available.map { "\"\(jsonEscape($0))\"" }.joined(separator: ", ")
        print("{\"error\": \"no_matching_window\", \"title_suffix\": \"\(jsonEscape(opts.titleSuffix))\", \"available_titles\": [\(avail)]}")
    } else {
        print("ERROR|no_matching_window|\(opts.titleSuffix)|\(titlesJoined)")
    }
    exit(0)
}

let win = matchingWindows[0]
let winTitle = opts.appRoot
    ? "\(opts.app) (application root)"
    : (opts.appScope ? "\(opts.app) (app scope)" : matchingTitles[0])

if opts.raise && !opts.appScope && !opts.appRoot {
    AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    Thread.sleep(forTimeInterval: 0.2)
}

struct DumpRow {
    let role: String
    let name: String
    let desc: String
    let val: String
    let url: String
    let frame: CGRect?
    let valueDescription: String?
}

let queue = DispatchQueue(label: "resultsQueue")
var rows: [DumpRow] = []
var appRootVisited: [AXUIElement] = []
let filterNeedle = opts.filterTitle.lowercased()

func claimForApplicationRoot(_ element: AXUIElement) -> Bool {
    if !opts.appRoot { return true }
    return queue.sync {
        if appRootVisited.contains(where: { CFEqual($0, element) }) {
            return false
        }
        appRootVisited.append(element)
        return true
    }
}

func walkTree(element: AXUIElement, depth: Int) {
    if depth > opts.maxDepth { return }
    if !claimForApplicationRoot(element) { return }

    let role = getAXAttribute(element: element, attribute: kAXRoleAttribute)

    if selectedRoles == nil || selectedRoles!.contains(role) {
        let name = getAXAttribute(element: element, attribute: kAXTitleAttribute)
        let desc = getAXAttribute(element: element, attribute: kAXDescriptionAttribute)
        let val = getAXAttribute(element: element, attribute: kAXValueAttribute)
        let url = getAXAttribute(element: element, attribute: kAXURLAttribute)

        // --filter-title: keep only elements whose title OR description contains
        // the substring (case-insensitive). Empty needle keeps everything.
        let keep = filterNeedle.isEmpty
            || name.lowercased().contains(filterNeedle)
            || desc.lowercased().contains(filterNeedle)
        if keep {
            let frame = opts.json ? getFrame(element: element) : nil
            let valueDescription = opts.json && opts.levelIndicatorDetails && ["AXLevelIndicator", "AXProgressIndicator"].contains(role)
                ? getAXAttribute(element: element, attribute: kAXValueDescriptionAttribute) : nil
            queue.sync {
                rows.append(DumpRow(role: role, name: name, desc: desc, val: val, url: url, frame: frame, valueDescription: valueDescription))
            }
        }
    }

    if depth < opts.maxDepth {
        let children = getAXUIElementChildren(element: element)
        if opts.ordered {
            for child in children { walkTree(element: child, depth: depth + 1) }
        } else {
            DispatchQueue.concurrentPerform(iterations: children.count) { i in
                walkTree(element: children[i], depth: depth + 1)
            }
        }
    }
}

let roots = opts.appRoot ? [axApp] : (opts.appScope ? matchingWindows : [win])
for root in roots {
    walkTree(element: root, depth: 0)
}

if opts.json {
    var out = "["
    for (idx, r) in rows.enumerated() {
        if idx > 0 { out += ", " }
        let preview = String(r.val.prefix(opts.valuePreviewMax))
        let url = r.url == "missing value" ? "" : r.url
        var frameStr = "null"
        if let f = r.frame {
            frameStr = "{\"x\": \(Int(f.origin.x.rounded())), \"y\": \(Int(f.origin.y.rounded())), "
                + "\"w\": \(Int(f.size.width.rounded())), \"h\": \(Int(f.size.height.rounded()))}"
        }
        let valueDescription = r.valueDescription.map { ", \"value_description\": \"\(jsonEscape(String($0.prefix(opts.valuePreviewMax))))\"" } ?? ""
        out += "{"
            + "\"role\": \"\(jsonEscape(r.role))\", "
            + "\"title\": \"\(jsonEscape(r.name))\", "
            + "\"description\": \"\(jsonEscape(r.desc))\", "
            + "\"value_preview\": \"\(jsonEscape(preview))\", "
            + "\"url\": \"\(jsonEscape(url))\", "
            + "\"frame\": \(frameStr)" + valueDescription
            + "}"
    }
    out += "]"
    print(out)
} else {
    // Preserve one four-column row per element even when accessible text has
    // tabs/newlines. JSON mode retains its original structured value semantics.
    func textCell(_ value: String) -> String {
        return value.replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\t", with: "\\t")
            .replacingOccurrences(of: "\r", with: "\\r")
            .replacingOccurrences(of: "\n", with: "\\n")
    }
    print("META|\(textCell(winTitle))|\(matchingWindows.count)")
    for r in rows {
        print("\(textCell(r.role))\t\(textCell(r.name))\t\(textCell(r.desc))\t\(textCell(r.val))")
    }
}
