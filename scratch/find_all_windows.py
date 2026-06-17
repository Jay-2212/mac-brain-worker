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
import sys

def get_attribute(element, attr):
    res, val = AXUIElementCopyAttributeValue(element, attr, None)
    if res == 0:
        return val
    return None

def traverse_and_extract(element, depth=0, max_elements=500, state=None):
    if state is None:
        state = {"url": None, "texts": [], "count": 0, "seen": set()}
        
    if state["count"] >= max_elements or depth > 30: # increased depth here to check
        return state

    role = get_attribute(element, kAXRoleAttribute)
    if not role:
        return state

    val_str = ""
    title_str = ""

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
            traverse_and_extract(child, depth + 1, max_elements, state)

    return state

def test():
    workspace = AppKit.NSWorkspace.sharedWorkspace()
    apps = workspace.runningApplications()
    
    print(f"Total running applications: {len(apps)}")
    for app in apps:
        if app.activationPolicy() == AppKit.NSApplicationActivationPolicyRegular:
            app_name = app.localizedName()
            pid = app.processIdentifier()
            
            app_element = AXUIElementCreateApplication(pid)
            
            # Try to get windows
            res, windows = AXUIElementCopyAttributeValue(app_element, kAXWindowsAttribute, None)
            if res == 0 and windows and len(windows) > 0:
                print(f"\n==========================================")
                print(f"Application: {app_name} (PID: {pid})")
                print(f"Number of windows: {len(windows)}")
                
                for idx, window in enumerate(windows):
                    title = get_attribute(window, kAXTitleAttribute)
                    print(f"  Window {idx}: {title}")
                    
                    # Test depth 10 vs depth 30
                    state_d10 = {"url": None, "texts": [], "count": 0, "seen": set()}
                    # Traverse with depth limit 10
                    def traverse_limit_10(element, depth=0, max_elements=500, state=None):
                        if state["count"] >= max_elements or depth > 10:
                            return state
                        role = get_attribute(element, kAXRoleAttribute)
                        if not role:
                            return state
                        val_str = ""
                        title_str = ""
                        # extract text
                        if role in ["AXStaticText", "AXTextField", "AXTextArea"]:
                            value = get_attribute(element, kAXValueAttribute)
                            val_str = str(value).strip() if value else ""
                            if val_str and val_str not in state["seen"]:
                                state["seen"].add(val_str)
                                state["texts"].append(val_str)
                                state["count"] += 1
                        elif role in ["AXButton", "AXLink"]:
                            title_val = get_attribute(element, kAXTitleAttribute)
                            title_str = str(title_val).strip() if title_val else ""
                            if title_str and title_str not in state["seen"]:
                                state["seen"].add(title_str)
                                state["texts"].append(title_str)
                                state["count"] += 1
                        # children
                        children = get_attribute(element, kAXChildrenAttribute)
                        if children:
                            for child in children:
                                if state["count"] >= 500:
                                    break
                                traverse_limit_10(child, depth + 1, 500, state)
                        return state

                    state_d10 = traverse_limit_10(window, state=state_d10)
                    
                    state_d30 = {"url": None, "texts": [], "count": 0, "seen": set()}
                    # Traverse with depth limit 30
                    def traverse_limit_30(element, depth=0, max_elements=500, state=None):
                        if state["count"] >= max_elements or depth > 30:
                            return state
                        role = get_attribute(element, kAXRoleAttribute)
                        if not role:
                            return state
                        val_str = ""
                        title_str = ""
                        # extract text
                        if role in ["AXStaticText", "AXTextField", "AXTextArea"]:
                            value = get_attribute(element, kAXValueAttribute)
                            val_str = str(value).strip() if value else ""
                            if val_str and val_str not in state["seen"]:
                                state["seen"].add(val_str)
                                state["texts"].append(val_str)
                                state["count"] += 1
                        elif role in ["AXButton", "AXLink"]:
                            title_val = get_attribute(element, kAXTitleAttribute)
                            title_str = str(title_val).strip() if title_val else ""
                            if title_str and title_str not in state["seen"]:
                                state["seen"].add(title_str)
                                state["texts"].append(title_str)
                                state["count"] += 1
                        # children
                        children = get_attribute(element, kAXChildrenAttribute)
                        if children:
                            for child in children:
                                if state["count"] >= 500:
                                    break
                                traverse_limit_30(child, depth + 1, 500, state)
                        return state
                    
                    state_d30 = traverse_limit_30(window, state=state_d30)
                    
                    print(f"    Depth 10 count: {state_d10['count']} elements")
                    print(f"    Depth 30 count: {state_d30['count']} elements")
                    
                    # Print first few elements from depth 30
                    print(f"    Sample texts (first 5):")
                    for t in state_d30["texts"][:5]:
                        print(f"      - {repr(t)}")

if __name__ == "__main__":
    test()
