// Eyes and hands for Jarvis's computer use, all with what macOS has (accessibility, Vision OCR, CGEvent): nothing to install.
//   screen look      prints JSON: the front app, its window, what is focused, and the labelled things in the window
//                    (accessibility tree first, then on-device OCR for text the tree does not name)
//   screen click X Y [count] [left|right]     screen scroll X Y LINES     screen mouse
// Coordinates are screen points from the top left. Clicking needs Accessibility permission for the app that starts this.
import AppKit
import ApplicationServices
import Vision

func attr(_ e: AXUIElement, _ name: String) -> AnyObject? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}
func str(_ e: AXUIElement, _ name: String) -> String {
  if let s = attr(e, name) as? String { return s }
  if let n = attr(e, name) as? NSNumber { return n.stringValue }
  return ""
}
func frame(_ e: AXUIElement) -> CGRect? {
  guard let p = attr(e, kAXPositionAttribute), let s = attr(e, kAXSizeAttribute) else { return nil }
  var pt = CGPoint.zero, sz = CGSize.zero
  AXValueGetValue(p as! AXValue, .cgPoint, &pt)
  AXValueGetValue(s as! AXValue, .cgSize, &sz)
  return CGRect(origin: pt, size: sz)
}
func say(_ o: Any) {
  let d = try! JSONSerialization.data(withJSONObject: o)
  print(String(data: d, encoding: .utf8)!)
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : ""

func point(_ i: Int) -> CGPoint { CGPoint(x: Double(args[i]) ?? 0, y: Double(args[i + 1]) ?? 0) }

if cmd == "mouse" {
  let p = CGEvent(source: nil)?.location ?? .zero
  say(["x": p.x, "y": p.y])
} else if cmd == "click", args.count >= 4 {
  let p = point(2)
  let count = args.count > 4 ? max(1, min(3, Int(args[4]) ?? 1)) : 1
  let right = args.count > 5 && args[5] == "right"
  let (down, up, button): (CGEventType, CGEventType, CGMouseButton) = right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
  CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(60_000)
  for i in 1...count {
    for t in [down, up] {
      let e = CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: button)
      e?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
      e?.post(tap: .cghidEventTap)
      usleep(40_000)
    }
  }
  say(["ok": true])
} else if cmd == "scroll", args.count >= 5 {
  CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point(2), mouseButton: .left)?.post(tap: .cghidEventTap)
  usleep(60_000)
  CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32(Double(args[4]) ?? 0), wheel2: 0, wheel3: 0)?.post(tap: .cghidEventTap)
  say(["ok": true])
} else if cmd == "look" {
  guard let front = NSWorkspace.shared.frontmostApplication else { say(["error": "no front app"]); exit(0) }
  let app = AXUIElementCreateApplication(front.processIdentifier)
  AXUIElementSetMessagingTimeout(app, 0.4)
  AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue) // lets Chrome and Electron apps show their pages
  let windowRef = attr(app, kAXFocusedWindowAttribute) ?? attr(app, kAXMainWindowAttribute) ?? (attr(app, kAXWindowsAttribute) as? [AnyObject])?.first
  guard let wr = windowRef, let win = Optional(wr as! AXUIElement), let wf = frame(win) else {
    say(["app": front.localizedName ?? "", "error": "no window"]); exit(0)
  }
  let screens = NSScreen.screens.map { $0.frame }
  let bounds = screens.reduce(CGRect.null) { $0.union($1) }
  let view = wf.intersection(bounds)

  var focused: [String: Any] = [:]
  if let f = attr(app, kAXFocusedUIElementAttribute) {
    let fe = f as! AXUIElement
    focused = ["role": str(fe, kAXRoleAttribute), "secure": str(fe, kAXSubroleAttribute) == "AXSecureTextField",
               "label": [str(fe, kAXTitleAttribute), str(fe, kAXDescriptionAttribute), str(fe, kAXPlaceholderValueAttribute)].first { !$0.isEmpty } ?? ""]
  }

  let keep: Set<String> = ["AXButton", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXComboBox",
    "AXSlider", "AXLink", "AXMenuItem", "AXStaticText", "AXRow", "AXCell", "AXImage", "AXTab", "AXDisclosureTriangle", "AXSwitch"]
  var items: [[String: Any]] = []
  var visited = 0
  let deadline = Date().addingTimeInterval(2.5)
  func walk(_ e: AXUIElement, _ depth: Int) {
    if depth > 16 || visited > 4000 || items.count > 400 || Date() > deadline { return }
    visited += 1
    let role = str(e, kAXRoleAttribute)
    if keep.contains(role), let f = frame(e), f.width > 2, f.height > 2, f.intersects(view) {
      let value = str(e, kAXValueAttribute)
      let text = role == "AXStaticText" ? [value, str(e, kAXTitleAttribute)] : [str(e, kAXTitleAttribute), str(e, kAXDescriptionAttribute), str(e, kAXPlaceholderValueAttribute), str(e, kAXHelpAttribute), str(e, kAXIdentifierAttribute)]
      let label = (text.first { !$0.isEmpty } ?? "").replacingOccurrences(of: "\n", with: " ")
      let editable = role == "AXTextField" || role == "AXTextArea" || role == "AXComboBox"
      if !label.isEmpty || editable || role == "AXCheckBox" || role == "AXSwitch" {
        let c = f.intersection(view)
        items.append(["role": role, "label": label, "value": role == "AXStaticText" ? "" : String(value.prefix(80)), "secure": str(e, kAXSubroleAttribute) == "AXSecureTextField",
                      "x": c.minX, "y": c.minY, "w": c.width, "h": c.height, "src": "ax"])
      }
    }
    for child in (attr(e, kAXChildrenAttribute) as? [AnyObject]) ?? [] { walk(child as! AXUIElement, depth + 1) }
  }
  walk(win, 0)

  // OCR of the window: text that the tree does not name (web pages, canvas apps, images of text).
  if CommandLine.arguments.contains("--ocr"), view.width > 20, view.height > 20 {
    let file = NSTemporaryDirectory() + "jarvis-screen-\(getpid()).png"
    let cap = Process()
    cap.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    cap.arguments = ["-x", "-R", "\(Int(view.minX)),\(Int(view.minY)),\(Int(view.width)),\(Int(view.height))", "-t", "png", file]
    try? cap.run(); cap.waitUntilExit()
    if let image = NSImage(contentsOfFile: file), let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
      let request = VNRecognizeTextRequest()
      request.recognitionLevel = .fast
      request.usesLanguageCorrection = false
      try? VNImageRequestHandler(cgImage: cg, options: [:]).perform([request])
      for o in request.results ?? [] {
        guard let t = o.topCandidates(1).first?.string, t.count > 1 else { continue }
        let b = o.boundingBox // normalized, origin bottom left
        items.append(["role": "OCR", "label": t, "value": "", "secure": false, "x": view.minX + b.minX * view.width, "y": view.minY + (1 - b.maxY) * view.height,
                      "w": b.width * view.width, "h": b.height * view.height, "src": "ocr"])
      }
    }
    try? FileManager.default.removeItem(atPath: file)
  }
  say(["app": front.localizedName ?? "", "window": ["title": str(win, kAXTitleAttribute), "x": view.minX, "y": view.minY, "w": view.width, "h": view.height],
       "focused": focused, "items": items])
} else {
  FileHandle.standardError.write("usage: screen look [--ocr] | click X Y [count] [left|right] | scroll X Y LINES | mouse\n".data(using: .utf8)!)
  exit(2)
}
