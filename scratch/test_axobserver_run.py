import sys
import time
from Foundation import NSRunLoop, NSDate
import AppKit
from ApplicationServices import (
    AXObserverCreate,
    AXObserverGetRunLoopSource,
    AXObserverAddNotification,
    AXUIElementCreateApplication,
    kAXTitleChangedNotification
)
from objc import callbackFor
import Quartz

@callbackFor(AXObserverCreate)
def callback(observer, element, notification, refcon):
    print(f"Received notification: {notification}")

def main():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    front_app = workspace.frontmostApplication()
    if not front_app:
        print("No front app")
        return
    pid = front_app.processIdentifier()
    print(f"Observing front app: {front_app.localizedName()} (PID: {pid})")
    
    res, observer = AXObserverCreate(pid, callback, None)
    if res != 0:
        print(f"AXObserverCreate failed with res={res}")
        return
    
    # Add observer's run loop source to the current run loop
    source = AXObserverGetRunLoopSource(observer)
    Quartz.CFRunLoopAddSource(
        Quartz.CFRunLoopGetCurrent(),
        source,
        Quartz.kCFRunLoopCommonModes
    )
    
    app_element = AXUIElementCreateApplication(pid)
    # Register for title changes
    res_add = AXObserverAddNotification(observer, app_element, kAXTitleChangedNotification, None)
    if res_add != 0:
        print(f"AXObserverAddNotification failed: {res_add}")
        return
        
    print("Observer successfully registered. Switch tabs or change window title in front app to test. Running loop...")
    
    # Run loop for 5 seconds
    for i in range(5):
        NSRunLoop.currentRunLoop().runUntilDate_(NSDate.dateWithTimeIntervalSinceNow_(1.0))
        print("ticked")

if __name__ == "__main__":
    main()
