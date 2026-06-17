import AppKit
import Quartz
from ApplicationServices import (
    AXUIElementCreateApplication,
    AXUIElementCopyAttributeValue,
    kAXFocusedWindowAttribute,
    kAXTitleAttribute,
    kAXRoleAttribute,
    kAXValueAttribute,
    kAXChildrenAttribute,
    kAXDescriptionAttribute,
)
import sys

def get_attribute(element, attr):
    res, val = AXUIElementCopyAttributeValue(element, attr, None)
    if res == 0:
        return val
    return None

def dump_tree(element, depth=0, max_depth=30, max_nodes=100, state=None):
    if state is None:
        state = {"count": 0}
    if state["count"] >= max_nodes or depth > max_depth:
        return

    role = get_attribute(element, kAXRoleAttribute)
    if not role:
        return

    title = get_attribute(element, kAXTitleAttribute)
    value = get_attribute(element, kAXValueAttribute)
    desc = get_attribute(element, kAXDescriptionAttribute)

    indent = "  " * depth
    print(f"{indent}Depth {depth} | Role: {role} | Title: {repr(title)} | Value: {repr(value)} | Desc: {repr(desc)}")
    state["count"] += 1

    children = get_attribute(element, kAXChildrenAttribute)
    if children:
        for child in children:
            dump_tree(child, depth + 1, max_depth, max_nodes, state)

def test():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    front_app = workspace.frontmostApplication()
    if not front_app:
        print("No frontmost application found.")
        return

    app_name = front_app.localizedName()
    pid = front_app.processIdentifier()
    print(f"Front App: {app_name} (PID: {pid})")

    app_element = AXUIElementCreateApplication(pid)
    res, window = AXUIElementCopyAttributeValue(app_element, kAXFocusedWindowAttribute, None)
    if res != 0 or not window:
        print(f"Could not get focused window (res={res})")
        return

    print("Dumping accessibility tree...")
    dump_tree(window, max_depth=30, max_nodes=150)

if __name__ == "__main__":
    test()
