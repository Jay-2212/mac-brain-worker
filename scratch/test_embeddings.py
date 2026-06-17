import requests
from sentence_transformers import SentenceTransformer

WORKER_URL = "https://mac-brain-worker.jb-brain.workers.dev"
INGEST_TOKEN = "mac-brain-secret-key-123"

def main():
    print("Loading SentenceTransformer model 'BAAI/bge-base-en-v1.5'...")
    model = SentenceTransformer('BAAI/bge-base-en-v1.5')
    
    # 1. Query with prefix (Required by BGE search queries)
    query_text_with_prefix = "Represent this sentence for searching relevant passages: next flight"
    vector_with_prefix = model.encode(query_text_with_prefix).tolist()
    
    # 2. Query without prefix
    query_text_no_prefix = "next flight"
    vector_no_prefix = model.encode(query_text_no_prefix).tolist()
    
    run_vectorize_query(vector_with_prefix, "With Prefix ('Represent this sentence...')")
    run_vectorize_query(vector_no_prefix, "Without Prefix")

def run_vectorize_query(vector, label):
    print(f"\nQuerying Cloudflare Worker /search-vector for: {label}")
    headers = {
        "Authorization": f"Bearer {INGEST_TOKEN}",
        "Content-Type": "application/json"
    }
    payload = {
        "vector": vector,
        "topK": 20
    }
    try:
        resp = requests.post(f"{WORKER_URL}/search-vector", json=payload, headers=headers, timeout=30)
        if resp.status_code == 200:
            results = resp.json().get("results", [])
            print(f"--- Results for: {label} ---")
            if not results:
                print("No matches found.")
            for r in results:
                print(f"Score: {r['score']:.4f} | Path: {r['path']}")
                print(f"Snippet: {r['text'][:250].strip()}...\n")
        else:
            print(f"Error querying /search-vector: {resp.status_code} - {resp.text}")
    except Exception as e:
        print(f"Network error during query: {e}")

if __name__ == "__main__":
    main()
