try:
    from ApplicationServices import (
        kAXFocusedWindowChangedNotification,
        kAXTitleChangedNotification,
        kAXFocusedUIElementChangedNotification,
        kAXValueChangedNotification
    )
    print("AX notification constants imported successfully!")
    print("kAXFocusedWindowChangedNotification:", kAXFocusedWindowChangedNotification)
    print("kAXTitleChangedNotification:", kAXTitleChangedNotification)
    print("kAXFocusedUIElementChangedNotification:", kAXFocusedUIElementChangedNotification)
    print("kAXValueChangedNotification:", kAXValueChangedNotification)
except Exception as e:
    print("AX constants import failed:", e)
