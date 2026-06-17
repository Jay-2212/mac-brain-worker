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
    kAXWindowsAttribute,
)
import time
import sys

def get_attribute(element, attr):
    res, val = AXUIElementCopyAttributeValue(element, attr, None)
    if res == 0:
        return val
    return None

def traverse_and_extract_adaptive(element, depth=0, max_elements=500, max_depth=15, state=None):
    if state is None:
        state = {"url": None, "texts": [], "count": 0, "seen": set()}
        
    if state["count"] >= max_elements or depth > max_depth:
        return state

    role = get_attribute(element, kAXRoleAttribute)
    if not role:
        return state

    # Adaptive depth boost for web views
    if role == "AXWebArea":
        max_depth = 35

    # Skip password/secure text entry fields
    if role == "AXTextField":
        subrole = get_attribute(element, "AXSubrole")
        if subrole == "AXSecureTextField":
            return state

    val_str = ""
    title_str = ""
    desc_str = ""

    # Extract URL if not found yet (only query these elements for URL)
    if not state["url"] and role in ["AXTextField", "AXComboBox", "AXValueIndicator"]:
        value = get_attribute(element, kAXValueAttribute)
        title = get_attribute(element, kAXTitleAttribute)
        desc = get_attribute(element, kAXDescriptionAttribute)
        
        val_str = str(value).strip() if value else ""
        title_str = str(title).strip() if title else ""
        desc_str = str(desc).strip() if desc else ""

        for s in [val_str, title_str, desc_str]:
            if s.startswith("http://") or s.startswith("https://"):
                state["url"] = s
                break
            if "www." in s or ".com/" in s or ".org/" in s:
                state["url"] = s if s.startswith("http") else "https://" + s
                break

    # Extract Text based on role
    if role in ["AXStaticText", "AXTextField", "AXTextArea"]:
        if not val_str:
            value = get_attribute(element, kAXValueAttribute)
            val_str = str(value).strip() if value else ""
        if val_str and val_str not in state["seen"]:
            state["seen"].add(val_str)
            state["texts"].append(val_str)
            state["count"] += 1
    elif role in ["AXButton", "AXLink"]:
        if not title_str:
            title = get_attribute(element, kAXTitleAttribute)
            title_str = str(title).strip() if title else ""
        if title_str and title_str not in state["seen"]:
            state["seen"].add(title_str)
            state["texts"].append(title_str)
            state["count"] += 1
    else:
        # Avoid checking value on layout or decorative container elements
        if role not in ["AXGroup", "AXScrollArea", "AXWebArea", "AXList", "AXRow", "AXTable", "AXSplitView", "AXImage", "AXOutline", "AXCell", "AXSplitter", "AXToolbar"]:
            if not val_str:
                value = get_attribute(element, kAXValueAttribute)
                val_str = str(value).strip() if value else ""
            if val_str and len(val_str) > 1 and not val_str.startswith("<") and not val_str.isdigit():
                if val_str not in state["seen"]:
                    state["seen"].add(val_str)
                    state["texts"].append(val_str)
                    state["count"] += 1

    # Traverse children
    children = get_attribute(element, kAXChildrenAttribute)
    if children:
        for child in children:
            if state["count"] >= max_elements:
                break
            traverse_and_extract_adaptive(child, depth + 1, max_elements, max_depth, state)

    return state

def test():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    apps = workspace.runningApplications()
    
    for app in apps:
        if app.activationPolicy() == AppKit.NSApplicationActivationPolicyRegular:
            app_name = app.localizedName()
            pid = app.processIdentifier()
            
            app_element = AXUIElementCreateApplication(pid)
            res, windows = AXUIElementCopyAttributeValue(app_element, kAXWindowsAttribute, None)
            if res == 0 and windows and len(windows) > 0:
                for idx, window in enumerate(windows):
                    title = get_attribute(window, kAXTitleAttribute)
                    if not title or app_name == "Finder":
                        continue
                    
                    start_time = time.time()
                    res_state = traverse_and_extract_adaptive(window)
                    elapsed = time.time() - start_time
                    
                    print(f"App: {app_name} | Window: {title}")
                    print(f"  Adaptive Traversal time: {elapsed:.4f}s")
                    print(f"  Extracted elements count: {res_state['count']}")
                    print(f"  Extracted URL: {res_state['url']}")
                    print(f"  Sample texts (first 5):")
                    for t in res_state["texts"][:5]:
                        print(f"    - {repr(t)}")
                    print("-" * 40)

if __name__ == "__main__":
    test()
