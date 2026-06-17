import sys
try:
    from ApplicationServices import (
        AXObserverCreate,
        AXObserverGetRunLoopSource,
        AXObserverAddNotification,
        AXUIElementCreateApplication
    )
    print("AXObserver imports successful!")
except Exception as e:
    print(f"AXObserver imports failed: {e}")
