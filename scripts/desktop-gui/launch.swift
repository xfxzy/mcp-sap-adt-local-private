import ApplicationServices
import AppKit
import CoreGraphics
import Darwin

struct LaunchError: Error {
    let message: String
    let started: Bool

    init(_ message: String, started: Bool = false) {
        self.message = message
        self.started = started
    }
}

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    attribute(element, "AXChildren") as? [AXUIElement] ?? []
}

func find(_ element: AXUIElement, depth: Int, where matches: (AXUIElement) -> Bool) -> AXUIElement? {
    if matches(element) { return element }
    guard depth > 0 else { return nil }
    for child in children(element) {
        if let match = find(child, depth: depth - 1, where: matches) { return match }
    }
    return nil
}

func wait<T>(_ seconds: TimeInterval, for value: () -> T?) -> T? {
    let end = ProcessInfo.processInfo.systemUptime + seconds
    repeat {
        if let result = value() { return result }
        Thread.sleep(forTimeInterval: 0.12)
    } while ProcessInfo.processInfo.systemUptime < end
    return nil
}

func unlocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return session["kCGSSessionOnConsoleKey"] as? Bool == true &&
        session["CGSSessionScreenIsLocked"] as? Bool != true
}

struct SapGui {
    let application: NSRunningApplication
    let ax: AXUIElement

    var isFrontmost: Bool {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == application.processIdentifier
    }

    func window(matching matches: (String) -> Bool) -> AXUIElement? {
        (attribute(ax, "AXWindows") as? [AXUIElement])?.first {
            matches(attribute($0, "AXTitle") as? String ?? "")
        }
    }

    func pressMenu(_ labels: Set<String>) throws {
        guard unlocked(), isFrontmost,
              let bar = attribute(ax, "AXMenuBar"),
              CFGetTypeID(bar) == AXUIElementGetTypeID(),
              let item = find(bar as! AXUIElement, depth: 3, where: {
                  (attribute($0, "AXRole") as? String) == "AXMenuItem" &&
                      labels.contains(attribute($0, "AXTitle") as? String ?? "")
              }),
              attribute(item, "AXEnabled") as? Bool == true else {
            throw LaunchError("SAP GUI menu unavailable: " + labels.sorted().joined(separator: " / "))
        }
        let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
        if result != .success {
            throw LaunchError("SAP GUI menu action returned \(result.rawValue).")
        }
    }

    func click(_ element: AXUIElement, in dialog: AXUIElement) throws {
        guard unlocked(), isFrontmost,
              let focusedWindow = attribute(ax, "AXFocusedWindow"),
              CFEqual(focusedWindow, dialog),
              let location = attribute(element, "AXPosition"),
              let extent = attribute(element, "AXSize"),
              CFGetTypeID(location) == AXValueGetTypeID(), CFGetTypeID(extent) == AXValueGetTypeID() else {
            throw LaunchError("The SAP GUI file chooser lost focus.")
        }
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(location as! AXValue, .cgPoint, &origin),
              AXValueGetValue(extent as! AXValue, .cgSize, &size),
              size.width > 0, size.height > 0 else {
            throw LaunchError("The SAP GUI file chooser control is hidden.")
        }
        let point = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
        for type: CGEventType in [.leftMouseDown, .leftMouseUp] {
            CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
        }
    }

    func enterPath(_ path: String, field: AXUIElement) throws {
        guard unlocked(), isFrontmost,
              let focused = attribute(ax, "AXFocusedUIElement"), CFEqual(focused, field) else {
            throw LaunchError("The SAP GUI filename field lost focus.")
        }
        func key(_ code: CGKeyCode, flags: CGEventFlags = [], character: UniChar? = nil) throws {
            for down in [true, false] {
                guard isFrontmost, let current = attribute(ax, "AXFocusedUIElement"),
                      CFEqual(current, field),
                      let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
                    throw LaunchError("The SAP GUI filename field lost focus.")
                }
                event.flags = flags
                if var character {
                    event.keyboardSetUnicodeString(stringLength: 1, unicodeString: &character)
                }
                event.post(tap: .cghidEventTap)
            }
        }
        try key(0, flags: .maskCommand)
        for character in path.utf16 { try key(0, character: character) }
        guard wait(1, for: { attribute(field, "AXValue") as? String == path ? true : nil }) != nil else {
            throw LaunchError("SAP GUI did not receive the expected script filename.")
        }
    }

    func run(script: String, output: String, timeout: TimeInterval) throws -> Data {
        let scriptWindow: (String) -> Bool = {
            $0.hasPrefix("Global script:") || $0.hasPrefix("Local script:") ||
                $0.range(of: #"^/app/con\[\d+\]/ses\[\d+\]:"#, options: .regularExpression) != nil
        }
        if window(matching: scriptWindow) != nil {
            throw LaunchError("Close the SAP GUI script editor before calling the bridge. Check any earlier operation before retrying.")
        }
        let loadedEditor: (String) -> Bool = { scriptWindow($0) && $0.hasSuffix(": " + script) }
        let dialogTitles: Set<String> = ["打开", "開啟", "Open", "Öffnen"]
        if !isFrontmost {
            guard let bundleURL = application.bundleURL else {
                throw LaunchError("Cannot locate the running SAP GUI for Java application.")
            }
            let open = Process()
            open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            open.arguments = ["-a", bundleURL.path]
            try open.run()
            open.waitUntilExit()
            guard open.terminationStatus == 0 else {
                throw LaunchError("macOS could not activate the running SAP GUI for Java application.")
            }
        }
        guard wait(3, for: { isFrontmost ? true : nil }) != nil else {
            throw LaunchError("Cannot bring SAP GUI for Java to the front. Bring its window to the front and retry.")
        }
        if window(matching: dialogTitles.contains) != nil {
            throw LaunchError("Close the current SAP GUI file chooser before calling the bridge.")
        }
        try pressMenu(["脚本...", "腳本...", "Scripting...", "Scripts...", "Script...", "Skripting...", "脚本…", "Scripting…"])
        guard let editor = wait(3, for: { window(matching: scriptWindow) }) else {
            throw LaunchError("SAP GUI did not open the script editor.")
        }
        var completed = false
        var started = false
        defer {
            if completed {
                if isFrontmost && unlocked() {
                    if let ownEditor = window(matching: loadedEditor) {
                        _ = AXUIElementPerformAction(ownEditor, kAXRaiseAction as CFString)
                        try? pressMenu(["关闭脚本窗口", "關閉腳本視窗", "Close Script Window", "Skriptfenster schließen"])
                    }
                }
            } else if !started && unlocked() && isFrontmost {
                if let ownDialog = window(matching: dialogTitles.contains),
                   let button = attribute(ownDialog, "AXCloseButton"), CFGetTypeID(button) == AXUIElementGetTypeID() {
                    _ = AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString)
                }
                if let currentEditor = window(matching: loadedEditor) {
                    _ = AXUIElementPerformAction(currentEditor, kAXRaiseAction as CFString)
                } else {
                    _ = AXUIElementPerformAction(editor, kAXRaiseAction as CFString)
                }
                try? pressMenu(["关闭脚本窗口", "關閉腳本視窗", "Close Script Window", "Skriptfenster schließen"])
            }
        }
        _ = AXUIElementPerformAction(editor, kAXRaiseAction as CFString)
        try pressMenu(["打开脚本...", "開啟腳本...", "Open Script...", "Open Script…", "Skript öffnen...", "打开脚本…"])
        guard let dialog = wait(3, for: { window(matching: dialogTitles.contains) }),
              let field = find(dialog, depth: 4, where: {
                  guard attribute($0, "AXRole") as? String == "AXTextField" else { return false }
                  let label = (attribute($0, "AXDescription") as? String ?? "").lowercased()
                  return ["文件名", "檔案名稱", "file name", "dateiname"].contains(where: label.hasPrefix)
              }),
              let openButton = find(dialog, depth: 4, where: {
                  attribute($0, "AXRole") as? String == "AXButton" &&
                      dialogTitles.contains(attribute($0, "AXDescription") as? String ?? "")
              }) else {
            throw LaunchError("Cannot identify the Java GUI script file chooser controls.")
        }
        try click(field, in: dialog)
        guard wait(1, for: {
            attribute(ax, "AXFocusedUIElement").map { CFEqual($0, field) } == true ? true : nil
        }) != nil else { throw LaunchError("Cannot focus the SAP GUI filename field.") }
        try enterPath(script, field: field)
        try click(openButton, in: dialog)
        guard let loaded = wait(4, for: { window(matching: loadedEditor) }) else {
            throw LaunchError("SAP GUI did not load the expected script file.")
        }
        _ = AXUIElementPerformAction(loaded, kAXRaiseAction as CFString)
        started = true
        do {
            try pressMenu(["播放", "Play", "Abspielen"])
        } catch {
            throw LaunchError("SAP GUI could not confirm the Play command. Check the script editor before retrying.", started: true)
        }
        guard let data: Data = wait(timeout, for: {
            guard let data = FileManager.default.contents(atPath: output), data.last == 10,
                  data.count <= 4_000_000 else { return nil }
            return data
        }) else {
            throw LaunchError("SAP GUI did not return a result. The operation may still be running or paused at a breakpoint. Check the GUI before retrying.", started: true)
        }
        completed = true
        return data
    }
}

func listSapGuiWindows() throws -> Data {
    guard unlocked() else { throw LaunchError("Unlock the macOS desktop to capture SAP GUI.") }
    let pids = Set(
        NSRunningApplication.runningApplications(withBundleIdentifier: "com.sap.platin")
            .map { Int($0.processIdentifier) }
    )
    guard !pids.isEmpty else {
        throw LaunchError("Open SAP GUI for Java and sign in to the target SAP system.")
    }
    let rawWindows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var entries: [[String: Any]] = []
    for window in rawWindows {
        guard let pid = window[kCGWindowOwnerPID as String] as? Int, pids.contains(pid),
              let id = window[kCGWindowNumber as String] as? Int,
              window[kCGWindowLayer as String] as? Int == 0,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds),
              rect.width > 0, rect.height > 0 else { continue }
        entries.append([
            "windowId": id,
            "title": window[kCGWindowName as String] as? String ?? "",
            "bounds": [
                "x": rect.origin.x,
                "y": rect.origin.y,
                "width": rect.size.width,
                "height": rect.size.height,
            ],
        ])
    }
    var json = try JSONSerialization.data(withJSONObject: entries, options: [])
    json.append(10)
    return json
}

do {
    let args = CommandLine.arguments
    if args.count == 2 && args[1] == "--windows" {
        let data = try listSapGuiWindows()
        FileHandle.standardOutput.write(data)
        exit(0)
    }
    guard args.count == 5, let timeout = Double(args[4]), (1...180).contains(timeout) else {
        throw LaunchError("Invalid SAP GUI helper arguments.")
    }
    guard AXIsProcessTrusted() else {
        throw LaunchError("Allow Codex in macOS System Settings > Privacy & Security > Accessibility, then restart Codex.")
    }
    guard unlocked() else { throw LaunchError("Unlock the macOS desktop to use SAP GUI.") }
    let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.sap.platin")
    guard apps.count == 1, let app = apps.first else {
        throw LaunchError("Open exactly one SAP GUI for Java application and sign in to the target SAP system.")
    }
    let lock = open(args[3], O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
    guard lock >= 0 else { throw LaunchError("Cannot open the SAP GUI bridge lock.") }
    defer { close(lock) }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
        throw LaunchError("Another SAP GUI desktop action is already running.")
    }
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(ax, 1)
    let data = try SapGui(application: app, ax: ax).run(script: args[1], output: args[2], timeout: timeout)
    FileHandle.standardOutput.write(data)
} catch let error as LaunchError {
    FileHandle.standardError.write(Data((error.message + "\n").utf8))
    exit(error.started ? 3 : 2)
} catch {
    FileHandle.standardError.write(Data("SAP GUI bridge failed. Check the SAP GUI script editor.\n".utf8))
    exit(3)
}
