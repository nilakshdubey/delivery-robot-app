import unittest

from backend.dijkstra import find_shortest_path


class FindShortestPathTests(unittest.TestCase):
    def setUp(self):
        # A small undirected campus map. Each road appears in both directions.
        self.graph = {
            "gate": {"library": 4, "quad": 2},
            "library": {"gate": 4, "quad": 1, "hub": 7},
            "quad": {"gate": 2, "library": 1, "hub": 8},
            "hub": {"library": 7, "quad": 8},
            "island": {},
        }

    def test_finds_lowest_cost_path(self):
        result = find_shortest_path(self.graph, "gate", "hub")

        self.assertIsNotNone(result)
        path, cost = result
        self.assertEqual(cost, 10)
        # Both routes cost 10, so either is a correct shortest path.
        self.assertIn(
            path,
            [
                ["gate", "quad", "hub"],
                ["gate", "quad", "library", "hub"],
            ],
        )

    def test_returns_none_when_paths_are_blocked(self):
        result = find_shortest_path(
            self.graph,
            "gate",
            "hub",
            blocked_edges=[("library", "hub"), ("quad", "hub")],
        )

        self.assertIsNone(result)

    def test_returns_none_for_a_separate_waypoint(self):
        self.assertIsNone(find_shortest_path(self.graph, "gate", "island"))


if __name__ == "__main__":
    unittest.main()
