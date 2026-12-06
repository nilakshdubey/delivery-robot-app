"""Small, adjustable ETA estimate for sample campus delivery routes."""

from math import ceil

# Sample speed model: about 8 seconds per graph-weight unit plus a short handoff.
SECONDS_PER_ROUTE_UNIT = 8
VERIFICATION_BUFFER_SECONDS = 30


def estimate_delivery_seconds(
    route_weight: float,
    seconds_per_route_unit: float = SECONDS_PER_ROUTE_UNIT,
    verification_buffer_seconds: int = VERIFICATION_BUFFER_SECONDS,
) -> int:
    """Estimate total trip and handoff time, rounded up to a whole second."""
    travel_seconds = route_weight * seconds_per_route_unit
    return ceil(travel_seconds + verification_buffer_seconds)
