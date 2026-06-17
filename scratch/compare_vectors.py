import numpy as np
import subprocess
import json
from sentence_transformers import SentenceTransformer

def cosine_similarity(a, b):
    return np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b))

def main():
    # 1. Fetch vector from Vectorize
    print("Fetching vector from Vectorize index 'mac-brain-index'...")
    cmd = [
        "npx", "wrangler", "vectorize", "get-vectors", "mac-brain-index",
        "--ids", "dd4037a9-5bb6-5fef-9de1-7e5ceafa40c3-0"
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, check=True)
        # Parse output JSON (it usually prints some logs and then the JSON block)
        stdout = res.stdout
        json_start = stdout.find("[")
        if json_start == -1:
            json_start = stdout.find("{")
        if json_start != -1:
            data = json.loads(stdout[json_start:])
        else:
            print("Failed to locate JSON in stdout:", stdout)
            return
            
        vector_db = data[0]["values"]
        print(f"Successfully retrieved database vector (length: {len(vector_db)}).")
    except Exception as e:
        print(f"Error fetching vector: {e}")
        return

    # 2. Generate embeddings locally
    print("Loading SentenceTransformer model...")
    model = SentenceTransformer('BAAI/bge-base-en-v1.5')
    
    # Text from Itinerary.pdf first chunk (exact full text retrieved from D1)
    chunk_text = "PNR/Booking Reference RDRDXN Confirmed Payment StatusComplete Passenger Information Mr Jay Bharti Adult | Male | IndiGo BluChip Membership No.: 032834406 Sector Seat 6E Add-ons AMD-NMI - Student NMI-IXE - Student Ahmedabad AMD - Sardar Vallabhbhai Patel International Airport (Terminal 1) 08:55 hrs, 29 May 2026 Navi Mumbai NMI - Navi Mumbai Airport 10:00 hrs, 29 May 2026 Navi Mumbai NMI - Navi Mumbai Airport 13:45 hrs, 29 May 2026 Mangaluru IXE - Mangalore International Airport 15:15 hrs, 29 May 2026 *Booking date reﬂects in UTC (Coordinated Universal Time), all other timings mentioned are as per local TIME *Date of booking 05 May 2026 01:59 6E 2046 (A321) 29 May 2026Check-in/Bag Drop Closes: 07:55 hrs Travel Time1h 5m 6E 841 (A320) 29 May 2026Check-in/Bag Drop Closes: 12:45 hrs Travel Time1h 30m Note 1. Foreigners intending to visit protected/restricted areas in the states of Arunachal Pradesh, Himachal Pradesh, Jammu & Kashmir, Meghalaya, Mizoram, Nagaland, Rajasthan, Sikkim, Uttarakhand and Andaman & Nicobar Islands must be in possession Protected Area Permit (PAP)/Restricted Area Permit (RAP) To apply please visit e-FRRO Home 2. Goods and Services Tax (GST) shall be levied at applicable rates on all air transportation services provided by IndiGo, except in cases specifically exempted under law. 3. This is not a GST invoice. For GST details, please refer the GST invoice which shall be sent to the email address in the name of the First passenger, mentioned in this itinerary. In case of a booking made by a GSTIN holder, the GST invoice shall be sent in the name of the GSTIN holder to the email address mentioned while providing the GSTIN information at the time of reservation. 4. Additionally, passengers may download the GST invoice using their PNR number on the IndiGo website www.goindigo.in. 5. GST shall also be applicable on any special services requested by the passenger at applicable rates. 6. Tax Invoices shall be only in INR, even in cases where the payment is made in a currency other than INR. 7. Airfare Charges include Base Fare and CUTE Charge. 8. PSF/ASF/UDF/ADF are collected on behalf of the Airport Authority of India (AAI)/Other Airport Operators. In case of no-show, you can claim the taxes on www.goindigo.in 9. To know more about DGCA regulations and policies to ensure a seamless and compliant travel experience. Click here 10. All Indian and foreign citizens traveling to Nagaland (except citizen of Nagaland) are required to obtain a mandatory Inner Line Permit (ILP) to enter the state. Apply here. Terms & Conditions *Date of booking 05 May 2026 01:59 Baggage Information S.No Sector Adult 1 AMD - IXE Check-in: 15 + 10KG, Cabin: Up to 7KG Check-in Cabin: One hand bag up to 7 KG and 115 CM (L+W+H), shall be allowed per customer. For contactless travel we recommend to place it under the seat in front, on board. Flight summary ₹ 4,557 ₹ 598 ₹ 675 ₹ 236 ₹ 708 ₹ 372 ₹ 262 ₹ 7,408 Total fare ₹ 7,408 AirFare Charge *"
    vector_doc_local = model.encode(chunk_text).tolist()
    
    # Query vectors
    vector_query_prefix = model.encode("Represent this sentence for searching relevant passages: next flight").tolist()
    vector_query_no_prefix = model.encode("next flight").tolist()
    vector_query_flight = model.encode("Represent this sentence for searching relevant passages: flight").tolist()
    
    # 3. Calculate similarities
    print("\n--- Cosine Similarities ---")
    
    # Check if local embedding matches database vector exactly
    sim_local_db = cosine_similarity(vector_doc_local, vector_db)
    print(f"1. Local Document Chunk Vector vs Database Vector: {sim_local_db:.6f}")
    if sim_local_db > 0.99:
        print("   -> Success: Local SentenceTransformer matches Database embeddings perfectly!")
    else:
        print("   -> Warning: Mismatch! Local SentenceTransformer does not match database vector!")
        
    # Check query similarities against the database vector
    sim_query_prefix = cosine_similarity(vector_query_prefix, vector_db)
    print(f"2. Query 'next flight' (with prefix) vs Database Vector: {sim_query_prefix:.6f}")
    
    sim_query_no_prefix = cosine_similarity(vector_query_no_prefix, vector_db)
    print(f"3. Query 'next flight' (no prefix) vs Database Vector: {sim_query_no_prefix:.6f}")

    sim_query_flight = cosine_similarity(vector_query_flight, vector_db)
    print(f"4. Query 'flight' (with prefix) vs Database Vector: {sim_query_flight:.6f}")

if __name__ == "__main__":
    main()
