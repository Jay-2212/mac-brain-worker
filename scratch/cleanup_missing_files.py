import os
import sqlite3
import subprocess
import json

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
                    missing.append(p)
        except Exception as e:
            print(f"Error parsing wrangler JSON: {e}")
            
    return found, missing

def remove_from_local_db(paths):
    db_path = os.path.expanduser("~/Documents/mac-orchestrator/sync_state.db")
    conn = sqlite3.connect(db_path)
    c = conn.cursor()
    
    print(f"Removing {len(paths)} missing files from local file_state...")
    # Delete in batches to avoid SQLite limits if there are thousands
    batch_size = 500
    for i in range(0, len(paths), batch_size):
        batch = paths[i:i+batch_size]
        placeholders = ", ".join("?" for _ in batch)
        c.execute(f"DELETE FROM file_state WHERE path IN ({placeholders})", batch)
        
    conn.commit()
    conn.close()
    print("Done!")

def main():
    local_files = get_local_files()
    print(f"Found {len(local_files)} total files in local file_state.")
    found, missing = check_d1_presence(local_files)
    print(f"Found in D1: {len(found)}")
    print(f"Missing from D1: {len(missing)}")
    
    if missing:
        remove_from_local_db(missing)
    else:
        print("No missing files found to clean up.")

if __name__ == "__main__":
    main()
