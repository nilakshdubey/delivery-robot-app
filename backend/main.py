"""A small FastAPI service for campus delivery robot routes and status."""

import json
from pathlib import Path
from typing import Literal

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from fastapi.staticfiles import StaticFiles

from backend.dijkstra import find_shortest_path
from backend.eta import estimate_delivery_seconds


# Locate the sample map relative to this file, so the server can start from
# either the project folder or another working directory.
GRAPH_FILE = Path(__file__).with_name("graph_data.json")
with GRAPH_FILE.open(encoding="utf-8") as file:
    CAMPUS_DATA = json.load(file)

# The map file stores each road once. Dijkstra's graph uses both directions.
GRAPH: dict[str, dict[str, float]] = {
    waypoint["id"]: {} for waypoint in CAMPUS_DATA["waypoints"]
}
for road in CAMPUS_DATA["edges"]:
    start = road["from"]
    end = road["to"]
    distance = road["weight"]
    GRAPH[start][end] = distance
    GRAPH[end][start] = distance

# A set makes it quick to check whether a road is currently closed.
BLOCKED_EDGES: set[tuple[str, str]] = set()

# This starter project keeps one simple robot state in memory.
ROBOT_STATE = {
    "status": "idle",
    "stage": "Idle",
    "battery_percent": 100,
    # None means the rover has not reported its position yet.
    "current_waypoint": None,
    "active_delivery": None,
    # The API appends to this only when a telemetry update reports a new point.
    "breadcrumb_trail": [],
}

# Jobs and face signatures are kept in memory for this beginner project.
DELIVERIES: dict[str, dict[str, object]] = {}
RECIPIENT_FACE_SIGNATURES: dict[str, np.ndarray] = {}
DELIVERY_FACE_SIGNATURES: dict[str, np.ndarray] = {}
NEXT_DELIVERY_NUMBER = 1
FACE_MATCH_THRESHOLD = 0.75
FACE_CASCADE = cv2.CascadeClassifier(
    str(Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml")
)

app = FastAPI(
    title="Campus Delivery Robot API",
    description="Plan routes and view simple robot telemetry.",
    version="1.0.0",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:8000",
        "http://localhost:8000",
        "http://127.0.0.1:5500",
        "http://localhost:5500",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:5174",
        "http://localhost:5174",
    ],
    allow_methods=["*"],
    allow_headers=["*"],
)


class RouteRequest(BaseModel):
    start: str
    destination: str


class EdgeRequest(BaseModel):
    start: str
    end: str


class TelemetryUpdate(BaseModel):
    # These fields are optional so one update can change only one value.
    status: str | None = None
    stage: Literal[
        "Idle", "To Pickup", "To Drop-off", "Verifying Recipient", "Delivered"
    ] | None = None
    battery_percent: int | None = Field(default=None, ge=0, le=100)
    current_waypoint: str | None = None
    active_delivery: str | None = None


class DeliveryRequest(BaseModel):
    pickup_id: str
    drop_id: str
    recipient_name: str = Field(min_length=1)
    created_by: str | None = None
    location_context: dict[str, float] | None = None


def edge_key(first: str, second: str) -> tuple[str, str]:
    """Give an undirected edge one consistent name in either direction."""
    return tuple(sorted((first, second)))


def require_waypoint(waypoint_id: str) -> None:
    """Return a clear API error when a waypoint ID is not on our campus map."""
    if waypoint_id not in GRAPH:
        raise HTTPException(status_code=404, detail=f"Unknown waypoint: {waypoint_id}")


def require_edge(start: str, end: str) -> None:
    """Check that two waypoints are joined by a road in the sample map."""
    require_waypoint(start)
    require_waypoint(end)
    if end not in GRAPH[start]:
        raise HTTPException(status_code=404, detail="No road connects those waypoints")


def extract_face_signature(image_bytes: bytes) -> np.ndarray:
    """Decode an image and return a normalized crop of its largest detected face.

    This simple OpenCV comparison is for a classroom/demo project. It is not
    secure enough to make real access-control or delivery decisions.
    """
    encoded_image = np.frombuffer(image_bytes, dtype=np.uint8)
    image = cv2.imdecode(encoded_image, cv2.IMREAD_COLOR)
    if image is None:
        raise ValueError("The uploaded file is not a readable image")

    gray_image = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    faces = FACE_CASCADE.detectMultiScale(
        gray_image, scaleFactor=1.1, minNeighbors=5, minSize=(40, 40)
    )
    if len(faces) == 0:
        raise ValueError("No face was found in the image")

    # Use the largest face if the image contains more than one.
    x, y, width, height = max(faces, key=lambda box: box[2] * box[3])
    face = gray_image[y : y + height, x : x + width]
    face = cv2.resize(face, (100, 100))
    return cv2.equalizeHist(face)


async def read_face_signature(image: UploadFile) -> np.ndarray:
    """Read an uploaded image and turn image errors into a helpful API response."""
    image_bytes = await image.read()
    try:
        return extract_face_signature(image_bytes)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@app.get("/health")
def health_check() -> dict[str, str]:
    """A small endpoint to confirm that the API is running."""
    return {"status": "ok"}


@app.get("/waypoints")
def list_waypoints() -> list[dict[str, str]]:
    """Return all named locations loaded from graph_data.json."""
    return CAMPUS_DATA["waypoints"]


@app.post("/routes/shortest")
def shortest_route(request: RouteRequest) -> dict[str, object]:
    """Find the lowest-cost route while skipping currently blocked roads."""
    require_waypoint(request.start)
    require_waypoint(request.destination)

    result = find_shortest_path(
        GRAPH,
        request.start,
        request.destination,
        blocked_edges=BLOCKED_EDGES,
    )
    if result is None:
        raise HTTPException(status_code=404, detail="No open route connects those waypoints")

    path, total_weight = result
    return {
        "path": path,
        "total_weight": total_weight,
        "estimated_seconds": estimate_delivery_seconds(total_weight),
    }


@app.post("/edges/block")
def block_edge(request: EdgeRequest) -> dict[str, object]:
    """Close a road until it is explicitly reopened."""
    require_edge(request.start, request.end)
    key = edge_key(request.start, request.end)
    BLOCKED_EDGES.add(key)
    return {"blocked": True, "edge": [request.start, request.end]}


@app.post("/edges/unblock")
def unblock_edge(request: EdgeRequest) -> dict[str, object]:
    """Reopen a road that was previously closed."""
    require_edge(request.start, request.end)
    key = edge_key(request.start, request.end)
    BLOCKED_EDGES.discard(key)
    return {"blocked": False, "edge": [request.start, request.end]}


@app.get("/edges/blocked")
def list_blocked_edges() -> dict[str, list[list[str]]]:
    """Show the roads that are currently closed."""
    return {"blocked_edges": [list(edge) for edge in sorted(BLOCKED_EDGES)]}


@app.get("/edges")
def list_edges() -> list[dict[str, object]]:
    """Return each campus road and its cost for the dashboard map."""
    return [dict(road) for road in CAMPUS_DATA["edges"]]


@app.get("/robot/status")
def get_robot_status() -> dict[str, object]:
    """Read the latest in-memory delivery and telemetry values."""
    return ROBOT_STATE.copy()


@app.patch("/robot/telemetry")
def update_robot_telemetry(update: TelemetryUpdate) -> dict[str, object]:
    """Update any provided robot status or telemetry fields."""
    changes = update.dict(exclude_unset=True)
    waypoint = changes.get("current_waypoint")
    if waypoint is not None:
        require_waypoint(waypoint)
        trail = ROBOT_STATE["breadcrumb_trail"]
        if not trail or trail[-1] != waypoint:
            trail.append(waypoint)

    ROBOT_STATE.update(changes)
    return ROBOT_STATE.copy()


@app.post("/deliveries", status_code=201)
def create_delivery(request: DeliveryRequest) -> dict[str, object]:
    """Create a job and save the cheapest currently open pickup-to-drop route."""
    global NEXT_DELIVERY_NUMBER
    require_waypoint(request.pickup_id)
    require_waypoint(request.drop_id)

    route = find_shortest_path(
        GRAPH,
        request.pickup_id,
        request.drop_id,
        blocked_edges=BLOCKED_EDGES,
    )
    if route is None:
        raise HTTPException(status_code=409, detail="No open route for this delivery")

    path, total_weight = route
    delivery_id = f"delivery-{NEXT_DELIVERY_NUMBER}"
    NEXT_DELIVERY_NUMBER += 1
    delivery = {
        "delivery_id": delivery_id,
        "pickup_id": request.pickup_id,
        "drop_id": request.drop_id,
        "recipient_name": request.recipient_name,
        "created_by": request.created_by,
        "path": path,
        "total_weight": total_weight,
        "estimated_seconds": estimate_delivery_seconds(total_weight),
        "status": "preparing",
        "reference_face_ready": False,
        "scan_status": "waiting",
    }
    if request.location_context is not None:
        delivery["location_context"] = request.location_context
    DELIVERIES[delivery_id] = delivery
    return delivery.copy()


@app.get("/deliveries")
def list_deliveries() -> list[dict[str, object]]:
    """List the delivery jobs created since the API started."""
    return [delivery.copy() for delivery in DELIVERIES.values()]


@app.get("/deliveries/{delivery_id}")
def get_delivery(delivery_id: str) -> dict[str, object]:
    """Read a job's current status, including the latest rover scan result."""
    delivery = DELIVERIES.get(delivery_id)
    if delivery is None:
        raise HTTPException(status_code=404, detail="Delivery not found")
    return delivery.copy()


@app.post("/deliveries/{delivery_id}/reference-face")
async def attach_delivery_reference_face(
    delivery_id: str, image: UploadFile = File(...)
) -> dict[str, object]:
    """Attach a reference face to a job before the rover reaches its drop-off."""
    delivery = DELIVERIES.get(delivery_id)
    if delivery is None:
        raise HTTPException(status_code=404, detail="Delivery not found")

    DELIVERY_FACE_SIGNATURES[delivery_id] = await read_face_signature(image)
    delivery["reference_face_ready"] = True
    delivery["status"] = "in_progress"
    ROBOT_STATE["active_delivery"] = delivery_id
    ROBOT_STATE["stage"] = "To Pickup"
    return {
        "delivery_id": delivery_id,
        "recipient_name": delivery["recipient_name"],
        "reference_face_ready": True,
    }


@app.post("/recipients/{recipient_name}/reference-face")
async def enroll_reference_face(
    recipient_name: str, image: UploadFile = File(...)
) -> dict[str, object]:
    """Save a face signature for later checks without keeping the uploaded photo."""
    if not recipient_name.strip():
        raise HTTPException(status_code=400, detail="Recipient name cannot be blank")
    RECIPIENT_FACE_SIGNATURES[recipient_name] = await read_face_signature(image)
    return {"recipient_name": recipient_name, "enrolled": True}


@app.post("/deliveries/{delivery_id}/verify-face")
async def verify_delivery_face(
    delivery_id: str, image: UploadFile = File(...)
) -> dict[str, object]:
    """Compare a captured face with the reference enrolled for this recipient."""
    delivery = DELIVERIES.get(delivery_id)
    if delivery is None:
        raise HTTPException(status_code=404, detail="Delivery not found")

    recipient_name = str(delivery["recipient_name"])
    # Prefer the photo attached to this job; support recipient enrollment too.
    reference = DELIVERY_FACE_SIGNATURES.get(delivery_id)
    if reference is None:
        reference = RECIPIENT_FACE_SIGNATURES.get(recipient_name)
    if reference is None:
        raise HTTPException(status_code=409, detail="No reference face enrolled for recipient")

    ROBOT_STATE["stage"] = "Verifying Recipient"
    delivery["scan_status"] = "scanning"
    try:
        captured_face = await read_face_signature(image)
    except HTTPException:
        # A bad or empty scan is retryable, so keep the job ready for another scan.
        delivery["scan_status"] = "mismatch"
        raise
    # The crops have the same size, so OpenCV returns one normalized similarity score.
    score = float(cv2.matchTemplate(reference, captured_face, cv2.TM_CCOEFF_NORMED)[0][0])
    matched = score >= FACE_MATCH_THRESHOLD

    if matched:
        delivery["status"] = "delivered"
        delivery["scan_status"] = "matched"
        ROBOT_STATE["stage"] = "Delivered"
        ROBOT_STATE["status"] = "delivered"
    else:
        delivery["scan_status"] = "mismatch"

    return {
        "delivery_id": delivery_id,
        "recipient_name": recipient_name,
        "matched": matched,
        "similarity": score,
        "stage": ROBOT_STATE["stage"],
    }


# Serve the browser UI from the same origin as this API. API routes above take
# precedence; / opens app/index.html when the app is served with Uvicorn.
APP_DIRECTORY = Path(__file__).resolve().parent.parent / "app"
app.mount("/", StaticFiles(directory=APP_DIRECTORY, html=True), name="delivery-ui")
