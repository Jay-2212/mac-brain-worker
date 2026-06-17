from ApplicationServices import AXValueGetValue, kAXValueCGRectType, AXUIElementCreateApplication, AXUIElementCopyAttributeValue, kAXFocusedWindowAttribute
import AppKit

def main():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    front_app = workspace.frontmostApplication()
    if front_app:
        pid = front_app.processIdentifier()
        app_el = AXUIElementCreateApplication(pid)
        res, window = AXUIElementCopyAttributeValue(app_el, kAXFocusedWindowAttribute, None)
        if res == 0 and window:
            res_frame, frame = AXUIElementCopyAttributeValue(window, "AXFrame", None)
            if res_frame == 0 and frame:
                try:
                    # In PyObjC, C APIs that pass pointers for output often return them as values in a tuple,
                    # so passing None as the pointer is standard.
                    ok, rect = AXValueGetValue(frame, kAXValueCGRectType, None)
                    print("AXValueGetValue success:", ok)
                    print("rect:", rect)
                    # Let's see if we can read coordinates
                    if ok:
                        # rect should be a CGRect structure in PyObjC
                        print("CGRect coordinates:")
                        print("  x:", rect.origin.x)
                        print("  y:", rect.origin.y)
                        print("  w:", rect.size.width)
                        print("  h:", rect.size.height)
                except Exception as e:
                    print("AXValueGetValue call failed:", e)

if __name__ == "__main__":
    main()
