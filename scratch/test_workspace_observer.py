import AppKit
from Foundation import NSObject, NSRunLoop, NSDate
import sys

class TestObserver(NSObject):
    def appActivated_(self, notification):
        app = notification.userInfo().objectForKey_(AppKit.NSWorkspaceApplicationKey)
        if app:
            print(f"App activated: {app.localizedName()} (PID: {app.processIdentifier()})")

    def spaceChanged_(self, notification):
        print("Space changed!")

def main():
    observer = TestObserver.alloc().init()
    observer.name = "Test"
    
    nc = AppKit.NSWorkspace.sharedWorkspace().notificationCenter()
    nc.addObserver_selector_name_object_(
        observer,
        "appActivated:",
        "NSWorkspaceDidActivateApplicationNotification",
        None
    )
    nc.addObserver_selector_name_object_(
        observer,
        "spaceChanged:",
        "NSWorkspaceActiveSpaceDidChangeNotification",
        None
    )
    print("Observers registered. Run loop running. Switch apps to see prints...")
    for _ in range(5):
        NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(1.0))
        print("tick")

if __name__ == "__main__":
    main()
