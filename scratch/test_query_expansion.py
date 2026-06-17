import requests
from sentence_transformers import SentenceTransformer

WORKER_URL = "https://mac-brain-worker.jb-brain.workers.dev"
INGEST_TOKEN = "mac-brain-secret-key-123"

def main():
    print("Loading SentenceTransformer model 'BAAI/bge-base-en-v1.5'...")
    model = SentenceTransformer('BAAI/bge-base-en-v1.5')
    
    # Define several candidate expanded queries to test
    queries = [
        # 1. Base query (unoptimized)
        "next flight",
        
        # 2. Base query with prefix
        "Represent this sentence for searching relevant passages: next flight",
        
        # 3. Hybrid vocabulary expansion (adding standard itinerary/ticket terms)
        "Represent this sentence for searching relevant passages: flight itinerary PNR booking reference passenger Jay Bharti",
        
        # 4. Chronological expansion (conjugating with the future date May 2026)
        "Represent this sentence for searching relevant passages: upcoming flight ticket itinerary after May 25 2026",
        
        # 5. Hybrid vocabulary + Chronological expansion combined
        "Represent this sentence for searching relevant passages: flight booking PNR itinerary passenger Jay Bharti after 2026-05-25"
    ]
    
    for q in queries:
        vector = model.encode(q).tolist()
        run_vectorize_query(vector, q)

def run_vectorize_query(vector, query_text):
    headers = {
        "Authorization": f"Bearer {INGEST_TOKEN}",
        "Content-Type": "application/json"
    }
    payload = {
        "vector": vector,
        "topK": 5
    }
    try:
        resp = requests.post(f"{WORKER_URL}/search-vector", json=payload, headers=headers, timeout=30)
        if resp.status_code == 200:
            results = resp.json().get("results", [])
            print(f"\nQuery: \"{query_text}\"")
            print("-" * 50)
            if not results:
                print("No matches found.")
            for idx, r in enumerate(results):
                # Print rank, score, path, and snippet
                print(f"#{idx+1} Score: {r['score']:.4f} | Path: {r['path']}")
                print(f"   Snippet: {r['text'][:150].strip()}...\n")
        else:
            print(f"Error: {resp.status_code} - {resp.text}")
    except Exception as e:
        print(f"Network error: {e}")

if __name__ == "__main__":
    main()
