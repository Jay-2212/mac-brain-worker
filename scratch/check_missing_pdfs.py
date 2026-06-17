import os
import sqlite3
import subprocess
import json
from collections import defaultdict

def get_local_files():
    db_path = os.path.expanduser("~/Documents/mac-orchestrator/sync_state.db")
    conn = sqlite3.connect(db_path)
    c = conn.cursor()
    c.execute("SELECT path, last_modified FROM file_state")
    rows = c.fetchall()
    conn.close()
    return rows

def check_d1_presence(paths):
    missing = []
    found = []
    
    for i in range(0, len(paths), 50):
        batch = paths[i:i+50]
        escaped_paths = [p.replace("'", "''") for p, _ in batch]
        formatted_paths = ", ".join(f"'{p}'" for p in escaped_paths)
        query = f"SELECT DISTINCT path FROM documents WHERE path IN ({formatted_paths});"
        
        cmd = [
            "npx", "wrangler", "d1", "execute", "mac-brain-db", 
            "--remote", "--json", f"--command={query}"
        ]
        
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            print(f"Wrangler error: {res.stderr}")
            continue
            
        try:
            data = json.loads(res.stdout)
            results = data[0].get("results", [])
            existing_paths = {row.get("path") for row in results}
            
            for p, mtime in batch:
                if p in existing_paths:
                    found.append(p)
                else:
                    missing.append((p, mtime))
        except Exception as e:
            print(f"Error parsing wrangler JSON: {e}")
            
    return found, missing

def main():
    local_files = get_local_files()
    print(f"Found {len(local_files)} total files in local file_state.")
    found, missing = check_d1_presence(local_files)
    print(f"Found in D1: {len(found)}")
    print(f"Missing from D1: {len(missing)}")
    
    # Analyze by extension
    missing_by_ext = defaultdict(list)
    for p, mtime in missing:
        ext = os.path.splitext(p)[1].lower()
        missing_by_ext[ext].append(p)
        
    print("\nMissing files by extension:")
    for ext, files in sorted(missing_by_ext.items(), key=lambda x: len(x[1]), reverse=True):
        print(f" - {ext}: {len(files)} files missing")
        
    print("\nSample missing files:")
    for ext, files in missing_by_ext.items():
        print(f"\n--- {ext} (showing up to 3) ---")
        for f in files[:3]:
            print(f"  {f}")

if __name__ == "__main__":
    main()

if __name__ == "__main__":
    main()
