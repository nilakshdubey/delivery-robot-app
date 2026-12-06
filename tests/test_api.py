import unittest

from fastapi.testclient import TestClient

from backend.main import BLOCKED_EDGES, ROBOT_STATE, app


class CampusRobotApiTests(unittest.TestCase):
    def setUp(self):
        # Reset shared in-memory state so each test starts with a clean campus.
        BLOCKED_EDGES.clear()
        ROBOT_STATE.update(
            {
                "status": "idle",
                "stage": "Idle",
                "battery_percent": 100,
                "current_waypoint": None,
                "active_delivery": None,
                "breadcrumb_trail": [],
            }
        )
        self.client = TestClient(app)

    def test_lists_waypoints_loaded_from_graph_file(self):
        response = self.client.get("/waypoints")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.json()), 8)
        self.assertEqual(response.json()[0]["id"], "main_gate")

    def test_plans_a_shortest_route(self):
        response = self.client.post(
            "/routes/shortest",
            json={"start": "main_gate", "destination": "delivery_hub"},
        )

        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["path"][0], "main_gate")
        self.assertEqual(body["path"][-1], "delivery_hub")
        self.assertEqual(body["total_weight"], 13)

    def test_blocked_edge_changes_route_and_can_be_unblocked(self):
        close_response = self.client.post(
            "/edges/block",
            json={"start": "student_center", "end": "cafeteria"},
        )
        self.assertEqual(close_response.status_code, 200)

        route_response = self.client.post(
            "/routes/shortest",
            json={"start": "main_gate", "destination": "delivery_hub"},
        )
        self.assertEqual(route_response.status_code, 200)
        self.assertNotIn("cafeteria", route_response.json()["path"])

        open_response = self.client.post(
            "/edges/unblock",
            json={"start": "cafeteria", "end": "student_center"},
        )
        self.assertEqual(open_response.status_code, 200)
        self.assertEqual(self.client.get("/edges/blocked").json()["blocked_edges"], [])

    def test_updates_robot_telemetry(self):
        response = self.client.patch(
            "/robot/telemetry",
            json={
                "status": "delivering",
                "battery_percent": 82,
                "current_waypoint": "library",
                "active_delivery": "parcel-123",
            },
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "delivering")
        self.assertEqual(response.json()["battery_percent"], 82)
        self.assertEqual(response.json()["current_waypoint"], "library")
        self.assertEqual(response.json()["active_delivery"], "parcel-123")


if __name__ == "__main__":
    unittest.main()
