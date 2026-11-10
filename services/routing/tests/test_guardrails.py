"""Geometry guardrail tests for the routing planner (routing.planner).

The planner used to return journeys that were optimal in fare/minutes but
geographically absurd — most visibly a 1.1 km trip across central Pretoria
that was routed 81 km via Soutpan because that was the cheapest sequence of
taxi legs in the seed data. These tests pin the guardrails that stop it:

- unreasonable detours are rejected and retried without the offending transfer,
- a plan that doubles back on itself is rejected,
- approximate town nodes (name-guessed pins) are never used as interchanges,
- no plan chains more than :data:`MAX_PLAN_LEGS` taxis,
- two ranks within :data:`MAX_WALK_KM` fall back to a walk leg,
- the missing-data penalty is one shared constant across both engines.

Mirrored by ``services/api/src/planner.test.ts`` — keep the expectations equal.
"""

import json
from math import isclose
from pathlib import Path

import pytest

from routing.planner import (
    MAX_PLAN_LEGS,
    MAX_WALK_KM,
    MISSING_COST_PENALTY,
    _distance_km,
    plan_journeys,
)

REPO_ROOT = Path(__file__).resolve().parents[3]

APPROXIMATE_NOTE = (
    "Shopping Centre destination - the surveyed track ends inside the "
    "Tshwane study area, so this location is approximate."
)


def rank(rank_id: str, lat: float, lng: float, notes: str | None = None) -> dict:
    """Seed-fixture style rank, optionally carrying the importer's landmark note."""
    entry: dict = {
        "id": rank_id,
        "name": f"{rank_id} Rank",
        "location": {"latitude": lat, "longitude": lng},
    }
    if notes is not None:
        entry["landmarkNotes"] = notes
    return entry


def leg(leg_id: str, from_rank_id: str, to_rank_id: str, fare: float, minutes: float) -> dict:
    return {
        "id": leg_id,
        "mode": "long_distance_taxi",
        "fromRankId": from_rank_id,
        "toRankId": to_rank_id,
        "fareZar": fare,
        "estimatedMinutes": minutes,
    }


def option_by_priority(result: dict, priority: str) -> dict:
    return next(option for option in result["options"] if option["priority"] == priority)


def hop_sequence(option: dict) -> list[str]:
    return [f"{plan_leg['fromRankId']}->{plan_leg['toRankId']}" for plan_leg in option["legs"]]


def test_missing_cost_penalty_is_the_shared_constant():
    """Both engines must charge the same figure for unknown fares/minutes.

    services/api/src/planner.ts declares MISSING_COST_PENALTY = 1_000_000; a
    divergence here silently changes which journeys each engine prefers.
    """
    assert MISSING_COST_PENALTY == 1_000_000


def test_mogul_street_to_schubart_park_walks_instead_of_the_81_km_loop():
    """The documented failure: two ranks 1.1 km apart were planned 81 km apart.

    With the guardrails, the absurd taxi plan is rejected and the trip becomes
    a single walk leg of roughly the straight-line distance.
    """
    ranks = json.loads((REPO_ROOT / "data/seed/ranks.json").read_text(encoding="utf8"))["ranks"]
    legs = json.loads((REPO_ROOT / "data/seed/legs.json").read_text(encoding="utf8"))["legs"]
    coords = {entry["id"]: entry["location"] for entry in ranks}
    origin, destination = "rank-f40", "rank-f45"
    straight_km = _distance_km(
        {"lat": coords[origin]["latitude"], "lng": coords[origin]["longitude"]},
        {"lat": coords[destination]["latitude"], "lng": coords[destination]["longitude"]},
    )
    assert isclose(straight_km, 1.1, abs_tol=0.1)  # the documented 1.1 km

    for priority in ("cheapest", "fastest", "easiest"):
        option = option_by_priority(plan_journeys(ranks, legs, origin, destination), priority)
        assert hop_sequence(option) == ["rank-f40->rank-f45"]
        assert option["legs"][0]["mode"] == "walk"
        assert option["totalFareZar"] == 0
        # Walk pace, not an 81 km taxi ride.
        assert option["totalMinutes"] <= 20


def test_detour_through_a_distant_transfer_is_rejected():
    """A cheap but enormous detour must lose to the direct leg once the
    offending change-over point is blacklisted."""
    ranks = [rank("A", -26.0, 28.0), rank("Y", -25.0, 27.0), rank("B", -26.05, 28.05)]
    edges = [
        leg("a-y", "A", "Y", 5, 30),
        leg("y-b", "Y", "B", 5, 30),
        leg("direct", "A", "B", 100, 200),
    ]

    cheapest = option_by_priority(plan_journeys(ranks, edges, "A", "B"), "cheapest")

    assert hop_sequence(cheapest) == ["A->B"]
    assert cheapest["totalFareZar"] == 100


def test_doubling_back_is_rejected():
    """Two consecutive legs pointing back the way they came is an out-and-back
    trip, not a journey: the direct leg wins after the retry."""
    ranks = [rank("A", -26.0, 28.0), rank("X", -26.2, 28.2), rank("B", -26.1, 28.1)]
    edges = [
        leg("a-x", "A", "X", 20, 40),
        leg("x-b", "X", "B", 20, 40),
        leg("direct", "A", "B", 100, 200),
    ]

    cheapest = option_by_priority(plan_journeys(ranks, edges, "A", "B"), "cheapest")

    assert hop_sequence(cheapest) == ["A->B"]


def test_approximate_town_node_is_not_a_transfer():
    """A rank whose pin was guessed from a name must not become an interchange;
    it stays usable as the start or end of a trip."""
    ranks = [rank("A", -26.0, 28.0), rank("T", -26.1, 28.1, APPROXIMATE_NOTE), rank("B", -26.2, 28.2)]
    edges = [
        leg("a-t", "A", "T", 10, 40),
        leg("t-b", "T", "B", 10, 40),
        leg("direct", "A", "B", 100, 200),
    ]

    cheapest = option_by_priority(plan_journeys(ranks, edges, "A", "B"), "cheapest")
    assert hop_sequence(cheapest) == ["A->B"]

    # ...but the same node is a legitimate destination.
    destination = option_by_priority(plan_journeys(ranks, edges, "A", "T"), "cheapest")
    assert hop_sequence(destination) == ["A->T"]


def test_leg_count_is_capped():
    """A four-leg chain must not be sold as a journey. The cap leaves the
    search unable to reach the destination, and the two ranks are close enough
    that walking is the honest answer instead."""
    ranks = [
        rank("A", -26.0, 28.0),
        rank("N1", -26.002, 28.002),
        rank("N2", -26.004, 28.004),
        rank("N3", -26.006, 28.006),
        rank("B", -26.008, 28.008),
    ]
    edges = [
        leg("a-n1", "A", "N1", 1, 2),
        leg("n1-n2", "N1", "N2", 1, 2),
        leg("n2-n3", "N2", "N3", 1, 2),
        leg("n3-b", "N3", "B", 1, 2),
    ]

    assert MAX_PLAN_LEGS == 3
    cheapest = option_by_priority(plan_journeys(ranks, edges, "A", "B"), "cheapest")

    assert hop_sequence(cheapest) == ["A->B"]
    assert cheapest["legs"][0]["mode"] == "walk"


def test_short_distance_falls_back_to_walking():
    """Two ranks within walking range with no taxi service between them get a
    walk leg rather than "no viable route"."""
    ranks = [rank("A", -26.0, 28.0), rank("B", -26.01, 28.01)]
    straight_km = _distance_km(
        {"lat": -26.0, "lng": 28.0},
        {"lat": -26.01, "lng": 28.01},
    )
    assert 0 < straight_km <= MAX_WALK_KM

    cheapest = option_by_priority(plan_journeys(ranks, [], "A", "B"), "cheapest")

    assert hop_sequence(cheapest) == ["A->B"]
    assert cheapest["legs"][0]["mode"] == "walk"
    assert cheapest["legs"][0]["fareZar"] == 0
    assert cheapest["totalMinutes"] == max(1, round(straight_km / 4.8 * 60))


def test_far_apart_ranks_without_service_do_not_invent_a_walk():
    """The walk fallback is bounded: 30 km between ranks stays "no route"."""
    ranks = [rank("A", -26.0, 28.0), rank("B", -26.2, 28.2)]

    with pytest.raises(ValueError, match="No viable route"):
        plan_journeys(ranks, [], "A", "B")


def test_same_rank_is_rejected():
    ranks = [rank("A", -26.0, 28.0)]
    with pytest.raises(ValueError, match="must be different"):
        plan_journeys(ranks, [], "A", "A")
