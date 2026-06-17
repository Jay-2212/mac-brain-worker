import AppKit
from ApplicationServices import AXUIElementCreateApplication, AXUIElementCopyAttributeValue, kAXFocusedWindowAttribute

def main():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    front_app = workspace.frontmostApplication()
    if front_app:
        pid = front_app.processIdentifier()
        app_el = AXUIElementCreateApplication(pid)
        res, window = AXUIElementCopyAttributeValue(app_el, kAXFocusedWindowAttribute, None)
        if res == 0 and window:
            res_frame, frame = AXUIElementCopyAttributeValue(window, "AXFrame", None)
            print("AXFrame result:", res_frame)
            print("AXFrame value type:", type(frame))
            print("AXFrame value:", frame)
            
            # Check if it has origin/size
            if frame:
                try:
                    print("origin:", frame.origin)
                    print("size:", frame.size)
                except Exception as e:
                    print("Access error:", e)

if __name__ == "__main__":
    main()
