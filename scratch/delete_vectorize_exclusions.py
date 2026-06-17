import os
import sqlite3
import uuid
import requests
from pathlib import Path

# Extract text logic from indexer.py
try:
    from pypdf import PdfReader
except ImportError:
    PdfReader = None

try:
    import docx
except ImportError:
    docx = None

try:
    import openpyxl
except ImportError:
    openpyxl = None

try:
    import pptx
except ImportError:
    pptx = None

DIRECTORIES_TO_INDEX = [
    os.path.expanduser("~/Documents"),
    os.path.expanduser("~/Downloads"),
    os.path.expanduser("~/Desktop"),
    os.path.expanduser("~/OneDrive - Manipal Academy of Higher Education")
]

EXCLUDED_SUBSTRINGS = ["RSS Feed", "Aeon-Reading", "VARC", "asptor", "Asptor"]
SUPPORTED_EXTENSIONS = {".txt", ".md", ".json", ".pdf", ".docx", ".xlsx", ".csv", ".pptx"}
CHUNK_SIZE = 500
OVERLAP = 50

WORKER_URL = "https://mac-brain-worker.jb-brain.workers.dev"
INGEST_TOKEN = "mac-brain-secret-key-123"

def extract_text(file_path):
    ext = Path(file_path).suffix.lower()
    try:
        if ext in {".txt", ".md", ".csv"}:
            with open(file_path, 'r', encoding='utf-8', errors='ignore') as f:
                return f.read()
        elif ext == ".json":
            with open(file_path, 'r', encoding='utf-8', errors='ignore') as f:
                import json
                data = json.load(f)
                return json.dumps(data, indent=2)
        elif ext == ".pdf":
            if not PdfReader:
                return ""
            reader = PdfReader(file_path)
            text = ""
            for page in reader.pages:
                extracted = page.extract_text()
                if extracted: text += extracted + "\n"
            return text
        elif ext == ".docx":
            if not docx:
                return ""
            doc = docx.Document(file_path)
            return "\n".join([para.text for para in doc.paragraphs])
        elif ext == ".xlsx":
            if not openpyxl:
                return ""
            wb = openpyxl.load_workbook(file_path, data_only=True)
            text = ""
            for sheet in wb.worksheets:
                for row in sheet.iter_rows(values_only=True):
                    row_data = [str(cell) for cell in row if cell is not None]
                    if row_data: text += " | ".join(row_data) + "\n"
            return text
        elif ext == ".pptx":
            if not pptx:
                return ""
            prs = pptx.Presentation(file_path)
            text = ""
            for slide in prs.slides:
                for shape in slide.shapes:
                    if hasattr(shape, "text"):
                        text += shape.text + "\n"
            return text
    except Exception as e:
        print(f"Error extracting {file_path}: {e}")
        return ""
    return ""

def chunk_text(text):
    words = text.split()
    chunks = []
    for i in range(0, len(words), CHUNK_SIZE - OVERLAP):
        chunk = " ".join(words[i:i + CHUNK_SIZE])
        if chunk.strip():
            chunks.append(chunk)
    return chunks

def should_exclude(path):
    parts = Path(path).parts
    for p in parts:
        for ex in EXCLUDED_SUBSTRINGS:
            if ex in p:
                return True
    return False

def discover_excluded_files():
    files_to_process = []
    for directory in DIRECTORIES_TO_INDEX:
        if not os.path.exists(directory):
            continue
        for root, dirs, files in os.walk(directory):
            if should_exclude(root):
                for file in files:
                    file_path = os.path.join(root, file)
                    ext = Path(file_path).suffix.lower()
                    if ext in SUPPORTED_EXTENSIONS:
                        files_to_process.append(file_path)
    return files_to_process

def delete_vectors_from_vectorize(ids):
    headers = {
        "Authorization": f"Bearer {INGEST_TOKEN}",
        "Content-Type": "application/json"
    }
    
    batch_size = 100  # Set to 100 as allowed by Vectorize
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

def main():
    print("Discovering files in excluded directories...")
    files = discover_excluded_files()
    print(f"Found {len(files)} files in excluded directories.")
    
    all_chunk_ids = []
    for idx, f in enumerate(files):
        print(f"[{idx+1}/{len(files)}] Processing {f}...")
        text = extract_text(f)
        if not text:
            # Safely generate chunk IDs 0-50 for files that couldn't be parsed
            for c_idx in range(50):
                chunk_id = f"{uuid.uuid5(uuid.NAMESPACE_URL, f)}-{c_idx}"
                all_chunk_ids.append(chunk_id)
            continue
            
        chunks = chunk_text(text)
        # Generate exact chunk IDs plus a safety margin of 10 chunks
        for c_idx in range(len(chunks) + 10):
            chunk_id = f"{uuid.uuid5(uuid.NAMESPACE_URL, f)}-{c_idx}"
            all_chunk_ids.append(chunk_id)
            
    print(f"Total generated chunk IDs to delete: {len(all_chunk_ids)}")
    if all_chunk_ids:
        delete_vectors_from_vectorize(all_chunk_ids)
    print("Done!")

if __name__ == "__main__":
    main()
