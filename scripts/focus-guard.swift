import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func axWindowList(_ pid: Int32) -> [AXUIElement] {
  let app = AXUIElementCreateApplication(pid)
  var ref: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &ref) == .success, let ref else { return [] }
  return (ref as? [AXUIElement]) ?? []
}

func axMainWindow(_ pid: Int32) -> AXUIElement? {
  let app = AXUIElementCreateApplication(pid)
  var ref: CFTypeRef?
  guard AXUIElementCopyAttributeValue(app, kAXMainWindowAttribute as CFString, &ref) == .success, let ref,
        CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
  return unsafeBitCast(ref, to: AXUIElement.self)
}

func axTitle(_ win: AXUIElement) -> String {
  var ref: CFTypeRef?
  guard AXUIElementCopyAttributeValue(win, kAXTitleAttribute as CFString, &ref) == .success, let ref else { return "" }
  return (ref as? String) ?? ""
}

// 当前桌面上最上面的窗口（CG 屏幕窗口列表按前到后排序，第一个 layer 0 的就是用户眼前的窗口）。
// 注意不能用应用的 AX 主窗口：它可能是该应用在别的桌面上的窗口（如 Chrome 在桌面2 的 DevTools 窗口），
// 以它为恢复目标会切桌面并把那个窗口顶上来。
// 显示器1（主显示器）当前桌面最上面的窗口：实例窗口落在显示器1，恢复就应该让显示器1
// 保持原样。只看系统最前面的窗口会在用户在其他桌面/显示器工作时恢复错对象。
func topVisibleWindowOnMainDisplay(pid: Int32?) -> (pid: Int32, title: String)? {
  let mainBounds = CGDisplayBounds(CGMainDisplayID())
  let wins = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  for w in wins {
    let layer = w[kCGWindowLayer as String] as? Int ?? -1
    if layer != 0 { continue }
    let alpha = w[kCGWindowAlpha as String] as? Double ?? 0
    if alpha <= 0 { continue }
    guard let ownerPid = w[kCGWindowOwnerPID as String] as? Int32 else { continue }
    if let pid, ownerPid != pid { continue }
    guard let b = w[kCGWindowBounds as String] as? [String: Any],
          let wx = b["X"] as? Double, let wy = b["Y"] as? Double,
          let ww = b["Width"] as? Double, let wh = b["Height"] as? Double else { continue }
    let center = CGPoint(x: wx + ww / 2, y: wy + wh / 2)
    if !mainBounds.contains(center) { continue }
    let title = w[kCGWindowName as String] as? String ?? ""
    return (ownerPid, title)
  }
  return nil
}

func findWindow(pid: Int32, title: String) -> AXUIElement? {
  let wins = axWindowList(pid)
  if !title.isEmpty {
    if let match = wins.first(where: { axTitle($0) == title }) {
      return match
    }
    // CGWindowName 与 AX 标题不一致：AX 带后缀（如 " - Google Chrome"），CG 没有，
    // 严格相等匹配不到时回退到 AX 主窗口会选错桌面上的窗口（如桌面2 的 DevTools），
    // 所以先按前缀匹配（互为前缀即同一窗口）。
    if let match = wins.first(where: { axTitle($0).hasPrefix(title) || title.hasPrefix(axTitle($0)) }) {
      return match
    }
  }
  return axMainWindow(pid) ?? wins.first
}

func raiseWindow(_ win: AXUIElement) {
  let raiseErr = AXUIElementPerformAction(win, kAXRaiseAction as CFString)
  let mainErr = AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
  guardLog("raiseWindow performErr=" + String(raiseErr.rawValue) + " setMainErr=" + String(mainErr.rawValue) + " axTitle=" + axTitle(win))
}

// 合成点击目标窗口下边框：HID 点击会让 WindowServer 直接激活被点窗口及其所在桌面，
// 不经过按应用激活（那会先升起该应用在其他桌面的窗口）。点边框而不是窗口中心，避免点到页面内容。
func clickWindow(pid: Int32, title: String) -> Bool {
  let wins = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  for w in wins {
    let ownerPid = w[kCGWindowOwnerPID as String] as? Int32 ?? 0
    if ownerPid != pid { continue }
    let layer = w[kCGWindowLayer as String] as? Int ?? -1
    if layer != 0 { continue }
    let name = w[kCGWindowName as String] as? String ?? ""
    if !title.isEmpty && name != title && !name.hasPrefix(title) && !title.hasPrefix(name) { continue }
    guard let b = w[kCGWindowBounds as String] as? [String: Any],
          let wx = b["X"] as? Double, let wy = b["Y"] as? Double,
          let ww = b["Width"] as? Double, let wh = b["Height"] as? Double, ww > 0, wh > 0 else { continue }
    let point = CGPoint(x: wx + min(80, ww / 2), y: wy + wh - 3)
    // 合成点击会把真实光标移到目标窗口，先记下当前位置，点完立刻 warp 回去，避免光标被抢走。
    let appMouse = NSEvent.mouseLocation
    let mainHeight = NSScreen.main?.frame.height ?? NSScreen.screens.first?.frame.height ?? 0
    let originalMouse = CGPoint(x: appMouse.x, y: mainHeight - appMouse.y)
    guard let source = CGEventSource(stateID: .hidSystemState),
          let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) else { return false }
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
    CGWarpMouseCursorPosition(originalMouse)
    if let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: originalMouse, mouseButton: .left) {
      move.post(tap: .cghidEventTap)
    }
    guardLog("clickWindow posted pid=" + String(pid) + " title=" + name)
    return true
  }
  return false
}

func activateAppByPath(_ appPath: String) {
  let opener = Process()
  opener.executableURL = URL(fileURLWithPath: "/usr/bin/open")
  opener.arguments = ["-a", appPath]
  try? opener.run()
  opener.waitUntilExit()
}

func pump(_ seconds: Double) {
  // 必须泵 RunLoop 而不是 Thread.sleep：不跑事件循环时 NSWorkspace 的前台缓存不更新，
  // 会一直看到守卫启动那一刻的前台应用。
  RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds))
}

let guardLogPath = ProcessInfo.processInfo.environment["WDT_GUARD_LOG_FILE"] ?? ""

func guardLog(_ message: String) {
  if guardLogPath.isEmpty { return }
  let line = String(format: "%.3f ", Date().timeIntervalSince1970) + message + String(UnicodeScalar(10))
  if !FileManager.default.fileExists(atPath: guardLogPath) {
    FileManager.default.createFile(atPath: guardLogPath, contents: nil)
  }
  if let handle = FileHandle(forWritingAtPath: guardLogPath) {
    handle.seekToEndOfFile()
    handle.write(Data(line.utf8))
    handle.closeFile()
  }
}

func installSpaceLogging() {
  NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.activeSpaceDidChangeNotification,
    object: nil,
    queue: nil,
  ) { _ in
    let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
    guardLog("activeSpaceDidChange frontPid=" + String(frontPid))
  }
}

func appPath(of pid: Int32) -> String? {
  NSRunningApplication(processIdentifier: pid)?.bundleURL?.path
}

// 反复抬起目标窗口直到它成为主窗口。只抬一次不够：cli auto 时 Electron 的激活还没结束，
 // 抬起请求会被 WindowServer 排队到它之后，短等看不到前台变化就误判失败走备用路，
 // 备用路按应用激活又会先升起该应用在其他桌面的窗口。等到目标窗口真正成为主窗口才停。
func isMainWindow(_ win: AXUIElement) -> Bool {
  var ref: CFTypeRef?
  guard AXUIElementCopyAttributeValue(win, kAXMainAttribute as CFString, &ref) == .success, let ref,
        CFGetTypeID(ref) == CFBooleanGetTypeID() else { return false }
  return CFBooleanGetValue(unsafeBitCast(ref, to: CFBoolean.self))
}

func raiseWindowUntilMain(pid: Int32, window: AXUIElement, timeout: Double) -> Bool {
  var waited = 0.0
  while waited < timeout {
    raiseWindow(window)
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && isMainWindow(window) {
      return true
    }
    pump(0.1)
    waited += 0.1
  }
  return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && isMainWindow(window)
}

func waitForFrontmost(pid: Int32, timeout: Double) -> Bool {
  var waited = 0.0
  while waited < timeout {
    if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
    pump(0.01)
    waited += 0.01
  }
  return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
}

let args = CommandLine.arguments

// 一次性模式：--top-title <pid> 打印该应用在当前桌面最上面窗口的标题（无则退出码 1）。
if args.count >= 2 && args[1] == "--top-window" {
  if let top = topVisibleWindowOnMainDisplay(pid: nil) {
    print(String(top.pid) + "\t" + top.title)
    exit(0)
  }
  exit(1)
}

if args.count >= 3 && args[1] == "--top-title" {
  guard let pid = Int32(args[2]) else { exit(2) }
  if let top = topVisibleWindowOnMainDisplay(pid: pid), !top.title.isEmpty {
    print(top.title)
    exit(0)
  }
  exit(1)
}

// 一次性模式：--raise <pid> <title>。先抬指定窗口（不激活整个应用，避免切到该应用其他桌面的窗口），
// 抬不起焦再 open -a 激活应用后重试。title 为空时抬该应用当前桌面最上面的窗口。
if args.count >= 4 && args[1] == "--raise" {
  guard let pid = Int32(args[2]) else { exit(2) }
  installSpaceLogging()
  var title = args[3]
  if title.isEmpty, let top = topVisibleWindowOnMainDisplay(pid: pid) { title = top.title }
  guardLog("raise-mode start pid=" + String(pid) + " title=" + title)
  if clickWindow(pid: pid, title: title) {
    if waitForFrontmost(pid: pid, timeout: 0.4) {
      if let win = findWindow(pid: pid, title: title), !isMainWindow(win) {
        _ = raiseWindowUntilMain(pid: pid, window: win, timeout: 0.8)
      }
      guardLog("raise-mode click ok")
      exit(0)
    }
    guardLog("raise-mode click did not front, fallback raise")
  }
  if let win = findWindow(pid: pid, title: title) {
    guardLog("raise-mode found window axTitle=" + axTitle(win))
    if raiseWindowUntilMain(pid: pid, window: win, timeout: 1.2) {
      guardLog("raise-mode raise-first ok")
      exit(0)
    }
    guardLog("raise-mode raise-first failed")
  } else {
    guardLog("raise-mode window not found by title")
  }
  guard let appPath = appPath(of: pid) else { exit(1) }
  activateAppByPath(appPath)
  if waitForFrontmost(pid: pid, timeout: 1.0) {
    if let win = findWindow(pid: pid, title: title) {
      _ = raiseWindowUntilMain(pid: pid, window: win, timeout: 1.0)
    }
    exit(0)
  }
  exit(1)
}

guard args.count == 3, let targetPid = Int32(args[1]), let previousPidArg = Int32(args[2]) else {
  exit(2)
}

// cli auto 开项目窗口时 IDE 会短暂激活自己。本守卫在它成为前台的第一时间把前台还给
// cli auto 前当前桌面最上面的窗口，避免窗口先闪到最上面再被抢回来，也避免切到该应用其他桌面的窗口。
// 恢复目标取当前桌面最上面的窗口（pid+标题）；取不到时回退到启动时的前台应用。
let fallback = (pid: previousPidArg, title: "")
let previous = topVisibleWindowOnMainDisplay(pid: nil) ?? fallback
let previousPid = previous.pid
let previousTitle = previous.title
let capturedWindow = findWindow(pid: previousPid, title: previousTitle)
installSpaceLogging()
guardLog("capture prevArgPid=" + String(previousPidArg) + " topPid=" + String(previousPid) + " topTitle=" + previousTitle + " axTitle=" + (capturedWindow.map { axTitle($0) } ?? "nil"))
let parentPid = getppid()
var wasTargetFrontmost = false
while true {
  // 父进程（wechatide-multi）退出后立即跟着退，避免守卫变成孤儿进程一直抢前台。
  if getppid() != parentPid { exit(0) }
  let isTargetFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid
  if isTargetFrontmost && !wasTargetFrontmost {
    guardLog("trigger")
    var restored = false
    if clickWindow(pid: previousPid, title: previousTitle) {
      restored = waitForFrontmost(pid: previousPid, timeout: 0.4)
      guardLog("click restored=" + String(restored))
      if restored, let capturedWindow, !isMainWindow(capturedWindow) {
        _ = raiseWindowUntilMain(pid: previousPid, window: capturedWindow, timeout: 0.8)
      }
    }
    if !restored, let capturedWindow {
      restored = raiseWindowUntilMain(pid: previousPid, window: capturedWindow, timeout: 1.2)
      guardLog("raise-first restored=" + String(restored))
    }
    if !restored, let path = appPath(of: previousPid) {
      guardLog("fallback open-a path=" + path)
      activateAppByPath(path)
      if waitForFrontmost(pid: previousPid, timeout: 1.0) {
        if let win = findWindow(pid: previousPid, title: previousTitle) {
          _ = raiseWindowUntilMain(pid: previousPid, window: win, timeout: 1.0)
        }
        restored = true
      }
    }
    if !restored {
      NSRunningApplication(processIdentifier: previousPid)?.activate(options: [])
    }
  }
  wasTargetFrontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid
  pump(0.01)
}
