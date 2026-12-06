# delivery-robot-app
Python web app and backend for an autonomous last-mile delivery robot featuring Dijkstra shortest-path routing, dynamic re-routing, real-time telemetry, obstacle alerts, and biometric parcel unlock tracking.

## Run locally

Install the Python packages with `pip install -r requirements.txt`, then start the API and delivery console from the project folder:

```powershell
uvicorn backend.main:app --reload
```

Open [http://127.0.0.1:8000](http://127.0.0.1:8000) in a browser. A reference photo is attached before a delivery changes from `preparing` to `in_progress`. The delivery console polls backend status; it does not simulate rover movement or use the browser camera for face scanning.
