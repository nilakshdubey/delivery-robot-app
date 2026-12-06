import unittest
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

import backend.main as api


class DeliveryAndFaceApiTests(unittest.TestCase):
    def setUp(self):
        # Keep tests independent even though the demo API stores state in memory.
        api.BLOCKED_EDGES.clear()
        api.DELIVERIES.clear()
        api.RECIPIENT_FACE_SIGNATURES.clear()
        api.DELIVERY_FACE_SIGNATURES.clear()
        api.NEXT_DELIVERY_NUMBER = 1
        api.ROBOT_STATE.update(
            {
                "status": "idle",
                "stage": "Idle",
                "battery_percent": 100,
                "current_waypoint": None,
                "active_delivery": None,
                "breadcrumb_trail": [],
            }
        )
        self.client = TestClient(api.app)

    def create_delivery(self):
        return self.client.post(
            "/deliveries",
            json={
                "pickup_id": "main_gate",
                "drop_id": "delivery_hub",
                "recipient_name": "Avery Student",
            },
        )

    def test_creates_and_lists_delivery_with_a_route(self):
        response = self.create_delivery()

        self.assertEqual(response.status_code, 201)
        job = response.json()
        self.assertEqual(job["pickup_id"], "main_gate")
        self.assertEqual(job["drop_id"], "delivery_hub")
        self.assertEqual(job["recipient_name"], "Avery Student")
        self.assertEqual(job["total_weight"], 13)
        self.assertEqual(job["status"], "preparing")
        self.assertEqual(self.client.get("/deliveries").json(), [job])
        self.assertEqual(self.client.get("/robot/status").json()["stage"], "Idle")

    def test_delivery_route_respects_blocked_edges(self):
        blocked = self.client.post(
            "/edges/block",
            json={"start": "student_center", "end": "cafeteria"},
        )
        self.assertEqual(blocked.status_code, 200)

        response = self.create_delivery()

        self.assertEqual(response.status_code, 201)
        job = response.json()
        self.assertNotIn("cafeteria", job["path"])
        # The best open route is gate → student center → library → engineering → hub (15).
        self.assertEqual(job["total_weight"], 15)

    def test_telemetry_can_update_and_read_rover_stage(self):
        response = self.client.patch(
            "/robot/telemetry",
            json={"stage": "To Drop-off", "current_waypoint": "library"},
        )

        self.assertEqual(response.status_code, 200)
        state = self.client.get("/robot/status").json()
        self.assertEqual(state["stage"], "To Drop-off")
        self.assertEqual(state["current_waypoint"], "library")

    def test_enrolls_and_verifies_matching_face(self):
        delivery = self.create_delivery().json()
        reference_face = np.arange(10000, dtype=np.uint8).reshape((100, 100))
        image_upload = {"image": ("face.png", b"test image", "image/png")}

        # Use a known image array so the API test checks its flow, not face detection.
        with patch.object(api, "extract_face_signature", return_value=reference_face):
            enrolled = self.client.post(
                f"/deliveries/{delivery['delivery_id']}/reference-face", files=image_upload
            )
            verified = self.client.post(
                f"/deliveries/{delivery['delivery_id']}/verify-face", files=image_upload
            )

        self.assertEqual(enrolled.status_code, 200)
        self.assertEqual(verified.status_code, 200)
        self.assertTrue(verified.json()["matched"])
        self.assertEqual(verified.json()["stage"], "Delivered")
        self.assertEqual(self.client.get("/robot/status").json()["stage"], "Delivered")
        self.assertEqual(self.client.get("/deliveries").json()[0]["status"], "delivered")

    def test_nonmatching_face_does_not_mark_delivery_as_delivered(self):
        delivery = self.create_delivery().json()
        reference_face = np.arange(10000, dtype=np.uint8).reshape((100, 100))
        other_face = 255 - reference_face
        image_upload = {"image": ("face.png", b"test image", "image/png")}

        with patch.object(api, "extract_face_signature", return_value=reference_face):
            self.client.post(
                f"/deliveries/{delivery['delivery_id']}/reference-face", files=image_upload
            )
        with patch.object(api, "extract_face_signature", return_value=other_face):
            response = self.client.post(
                f"/deliveries/{delivery['delivery_id']}/verify-face", files=image_upload
            )

        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["matched"])
        self.assertEqual(self.client.get("/deliveries").json()[0]["status"], "in_progress")
        self.assertEqual(self.client.get("/robot/status").json()["stage"], "Verifying Recipient")


if __name__ == "__main__":
    unittest.main()
