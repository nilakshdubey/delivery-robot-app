"""A small FastAPI service for campus delivery robot routes and status."""

import json
from pathlib import Path

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from backend.dijkstra import find_shortest_path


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
    "battery_percent": 100,
    "current_waypoint": "main_gate",
    "active_delivery": None,
}

app = FastAPI(
    title="Campus Delivery Robot API",
    description="Plan routes and view simple robot telemetry.",
    version="1.0.0",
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
    battery_percent: int | None = Field(default=None, ge=0, le=100)
    current_waypoint: str | None = None
    active_delivery: str | None = None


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
    return {"path": path, "total_weight": total_weight}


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

    ROBOT_STATE.update(changes)
    return ROBOT_STATE.copy()
