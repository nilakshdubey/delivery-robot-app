"""Find a shortest route through a weighted campus graph."""

from heapq import heappop, heappush
from typing import Iterable


def find_shortest_path(
    graph: dict[str, dict[str, float]],
    start: str,
    destination: str,
    blocked_edges: Iterable[tuple[str, str]] | None = None,
) -> tuple[list[str], float] | None:
    """Return the cheapest path and its total weight, or None if unreachable.

    ``graph`` maps each waypoint to its neighbors and the cost of each edge.
    Edges in ``blocked_edges`` are treated as closed in either direction.
    All edge weights should be non-negative, as required by Dijkstra's algorithm.
    """
    if start not in graph or destination not in graph:
        raise ValueError("start and destination must be waypoints in the graph")

    # Normalize blocked edges so (A, B) blocks the route both ways.
    closed_edges = {
        frozenset((first, second)) for first, second in (blocked_edges or [])
    }

    # Keep the best known cost to reach each waypoint and how we got there.
    costs = {waypoint: float("inf") for waypoint in graph}
    previous: dict[str, str | None] = {waypoint: None for waypoint in graph}
    costs[start] = 0

    # The priority queue always gives us the not-yet-processed closest waypoint.
    queue: list[tuple[float, str]] = [(0, start)]

    while queue:
        current_cost, current = heappop(queue)

        # Older, more expensive entries can remain in the queue; skip those.
        if current_cost > costs[current]:
            continue
        if current == destination:
            break

        # Try each open road leaving this waypoint.
        for neighbor, edge_cost in graph[current].items():
            if edge_cost < 0:
                raise ValueError("Dijkstra's algorithm requires non-negative weights")
            if frozenset((current, neighbor)) in closed_edges:
                continue

            new_cost = current_cost + edge_cost
            if new_cost < costs.get(neighbor, float("inf")):
                costs[neighbor] = new_cost
                previous[neighbor] = current
                heappush(queue, (new_cost, neighbor))

    # An infinite cost means no route was found.
    if costs[destination] == float("inf"):
        return None

    # Follow the previous-waypoint links backwards, then reverse the route.
    path = []
    waypoint: str | None = destination
    while waypoint is not None:
        path.append(waypoint)
        waypoint = previous[waypoint]
    path.reverse()
    return path, costs[destination]
