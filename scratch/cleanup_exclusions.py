import os
import sqlite3
import subprocess
import json
import requests

WORKER_URL = "https://mac-brain-worker.jb-brain.workers.dev"
INGEST_TOKEN = "mac-brain-secret-key-123"
DB_PATH = os.path.expanduser("~/Documents/mac-orchestrator/sync_state.db")

def fetch_excluded_ids_from_d1():
    print("Fetching excluded document IDs from remote D1...")
    ids = []
    limit = 5000
    offset = 0
    
    while True:
        query = (
            "SELECT id FROM documents "
            "WHERE path LIKE '%/RSS Feed/%' "
            "OR path LIKE '%/Aeon-Reading/%' "
            "OR path LIKE '%/VARC%' "
            "OR path LIKE '%/asptor/%' "
            "OR path LIKE '%/Asptor/%' "
            f"LIMIT {limit} OFFSET {offset};"
        )
        
        cmd = [
            "npx", "wrangler", "d1", "execute", "mac-brain-db", 
            "--remote", "--json", f"--command={query}"
        ]
        
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            print(f"Wrangler error: {res.stderr}")
            break
            
        try:
            data = json.loads(res.stdout)
            results = data[0].get("results", [])
            if not results:
                break
            
            for row in results:
                ids.append(row.get("id"))
                
            print(f"Fetched {len(ids)} IDs so far...")
            if len(results) < limit:
                break
                
            offset += limit
        except Exception as e:
            print(f"Error parsing wrangler JSON: {e}")
            break
            
    print(f"Total excluded IDs fetched: {len(ids)}")
    return ids

def delete_vectors_from_vectorize(ids):
    print(f"Pruning {len(ids)} vectors from Vectorize index...")
    headers = {
        "Authorization": f"Bearer {INGEST_TOKEN}",
        "Content-Type": "application/json"
    }
    
    batch_size = 1000
    for i in range(0, len(ids), batch_size):
        batch = ids[i:i+batch_size]
        print(f"Deleting batch {i // batch_size + 1}/{(len(ids) - 1) // batch_size + 1} (size: {len(batch)})...")
        
        resp = requests.post(
            f"{WORKER_URL}/cleanup-vectors",
            headers=headers,
            json={"ids": batch},
            timeout=60
        )
        
        if resp.status_code == 200:
            print("  Batch deleted successfully.")
        else:
            print(f"  Failed to delete batch: {resp.status_code} - {resp.text}")

def delete_from_remote_d1():
    print("Deleting excluded document records from remote D1...")
    query = (
        "DELETE FROM documents "
        "WHERE path LIKE '%/RSS Feed/%' "
        "OR path LIKE '%/Aeon-Reading/%' "
        "OR path LIKE '%/VARC%' "
        "OR path LIKE '%/asptor/%' "
        "OR path LIKE '%/Asptor/%';"
    )
    
    cmd = [
        "npx", "wrangler", "d1", "execute", "mac-brain-db", 
        "--remote", f"--command={query}"
    ]
    
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode == 0:
        print("Successfully deleted records from remote D1.")
    else:
        print(f"Wrangler error deleting from D1: {res.stderr}")

def delete_from_local_db():
    print(f"Deleting excluded files from local sync_state.db at {DB_PATH}...")
    if not os.path.exists(DB_PATH):
        print("Local database file not found!")
        return
        
    conn = sqlite3.connect(DB_PATH)
    c = conn.cursor()
    
    # Let's count first to see how many matching records we have locally
    c.execute(
        "SELECT COUNT(*) FROM file_state "
        "WHERE path LIKE '%/RSS Feed/%' "
        "OR path LIKE '%/Aeon-Reading/%' "
        "OR path LIKE '%/VARC%' "
        "OR path LIKE '%/asptor/%' "
        "OR path LIKE '%/Asptor/%';"
    )
    countBefore = c.fetchone()[0]
    print(f"Found {countBefore} files in local file_state matching exclusion pattern.")
    
    c.execute(
        "DELETE FROM file_state "
        "WHERE path LIKE '%/RSS Feed/%' "
        "OR path LIKE '%/Aeon-Reading/%' "
        "OR path LIKE '%/VARC%' "
        "OR path LIKE '%/asptor/%' "
        "OR path LIKE '%/Asptor/%';"
    )
    
    conn.commit()
    conn.close()
    print("Successfully deleted records from local file_state.")

def main():
    ids = fetch_excluded_ids_from_d1()
    if ids:
        delete_vectors_from_vectorize(ids)
        delete_from_remote_d1()
    else:
        print("No vectors found to delete from Vectorize.")
        
    delete_from_local_db()

if __name__ == "__main__":
    main()
