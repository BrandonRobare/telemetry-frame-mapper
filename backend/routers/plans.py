from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, computed_field
from sqlalchemy.orm import Session as DBSession

from ..core.config import get_config
from ..db.database import get_db
from ..db.models import CoverageRun, MissionPlan, TargetArea
from ..services.mission_planner import (
    edge_warnings,
    estimate_batteries,
    evaluate_rth_terrain_safety,
    gap_coverage,
    generate_lawnmower,
    generate_lawnmower_from_gaps,
    segment_plan,
    validate_plan,
    write_gpx,
    write_kml,
)

router = APIRouter(prefix="/plans", tags=["plans"])

def _exports_dir() -> Path:
    """Directory for plan KML/GPX, honouring the configured ``exports_dir``.

    This was previously anchored to the package root to be independent of the
    working directory. That held, but it also put plan exports outside the
    configured ``exports_dir``, so they were invisible to /storage/summary, the
    disk-lifecycle policy, and artifact backup — nothing ever cleaned them up.

    Config paths are already resolved to absolute at load, so the original
    working-directory concern does not return.
    """
    path = Path(get_config().exports_dir)
    path.mkdir(parents=True, exist_ok=True)
    return path


def _plan_generation_or_422(generator, **kwargs):
    try:
        result = generator(**kwargs)
        if result is not None and result["terrain_missing_points"]:
            raise HTTPException(
                status_code=422,
                detail=(
                    "No plan was made: terrain following needs ground elevation along the "
                    f"whole route, and {result['terrain_missing_points']} points have none. "
                    "Set TERRAIN_DEM_PATH to a terrain model that covers the area, or turn "
                    "terrain following off."
                ),
            )
        if result is not None:
            result["batteries_estimated"] = estimate_batteries(
                result["total_distance_m"], battery_range_m=get_config().battery_range_m
            )
        return result
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# Overlaps are fractions: 0 means adjacent images just touch, and 1 would mean zero
# lane/waypoint spacing. Negative values space lanes wider than the camera footprint.
Overlap = Annotated[float, Field(ge=0, lt=1)]

# Metres on the ground between the route and the drawn edge. Not the battery margin.
EdgeDistance = Annotated[float, Field(ge=0, allow_inf_nan=False)]


class PlanIn(BaseModel):
    target_area_id: int
    altitude_ft: float = Field(gt=0)
    side_overlap_pct: Overlap
    forward_overlap_pct: Overlap
    terrain_follow: bool = False
    edge_distance_m: EdgeDistance = 0.0


class PlanOut(BaseModel):
    id: int
    target_area_id: int
    altitude_ft: float | None
    side_overlap_pct: float | None
    forward_overlap_pct: float | None
    lane_count: int | None
    total_distance_m: float | None
    batteries_estimated: float | None
    lanes_geojson: str | None
    kml_path: str | None
    gpx_path: str | None

    model_config = {"from_attributes": True}

    @computed_field
    @property
    def outside_transits(self) -> list[int]:
        """Zero-based departure lanes whose transit to the next lane leaves the survey area."""
        return json.loads(self.lanes_geojson or "{}").get("outside_transits", [])

    @computed_field
    @property
    def terrain_follow(self) -> bool:
        """Whether the waypoints carry terrain-following altitudes above sea level."""
        geometries = json.loads(self.lanes_geojson or "{}").get("geometries", [])
        return bool(geometries) and len(geometries[0]["coordinates"][0]) == 3

    @computed_field
    @property
    def edge_distance_m(self) -> float:
        """Metres the route keeps from the drawn edge, except on ``outside_transits``."""
        return json.loads(self.lanes_geojson or "{}").get("edge_distance_m", 0.0)

    @computed_field
    @property
    def edge_warnings(self) -> list[str]:
        """Parts the edge distance left without lanes, or cut into pieces."""
        return edge_warnings(json.loads(self.lanes_geojson or "{}"))


class PlanGenerateFromGapsIn(BaseModel):
    coverage_run_id: int
    altitude_ft: float = Field(gt=0)
    side_overlap_pct: Overlap
    forward_overlap_pct: Overlap
    terrain_follow: bool = False
    edge_distance_m: EdgeDistance = 0.0


class GapCoverageOut(BaseModel):
    gap_index: int
    center: list[float]
    """Longitude and latitude of the middle of the gap."""
    area_m2: float
    covered_fraction: float
    """Share of the gap, from 0 to 1, under the planned lanes' swaths."""


class GapPlanOut(PlanOut):
    gaps: list[GapCoverageOut] = []


class ValidationOut(BaseModel):
    plan_id: int
    valid: bool
    warnings: list[str]
    violations: list[str]
    info: list[str] = []


class SegmentOut(BaseModel):
    index: int
    from_lane: int
    to_lane: int
    distance_m: float
    landing_wpt: list[float] | None = None
    resume_wpt: list[float] | None = None
    lanes_geojson: str | None = None
    kml_path: str | None = None
    gpx_path: str | None = None


# ---------------------------------------------------------------------------
# Generate plan from target area
# ---------------------------------------------------------------------------


@router.post("/generate", response_model=PlanOut)
def generate_plan(body: PlanIn, db: DBSession = Depends(get_db)):
    area = db.query(TargetArea).filter(TargetArea.id == body.target_area_id).first()
    if not area:
        raise HTTPException(status_code=404, detail="Target area not found")

    result = _plan_generation_or_422(
        generate_lawnmower,
        target_geojson=area.geom_geojson,
        altitude_ft=body.altitude_ft,
        side_overlap=body.side_overlap_pct,
        forward_overlap=body.forward_overlap_pct,
        terrain_follow=body.terrain_follow,
        edge_distance_m=body.edge_distance_m,
    )

    plan = MissionPlan(
        target_area_id=body.target_area_id,
        altitude_ft=body.altitude_ft,
        side_overlap_pct=body.side_overlap_pct,
        forward_overlap_pct=body.forward_overlap_pct,
        lane_count=result["lane_count"],
        total_distance_m=result["total_distance_m"],
        batteries_estimated=result["batteries_estimated"],
        lanes_geojson=result["lanes_geojson"],
        lane_spacing_ft=None,
        coverage_run_id=None,
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    kml_path = write_kml(plan.id, result["lanes_geojson"], _exports_dir())
    gpx_path = write_gpx(plan.id, result["lanes_geojson"], _exports_dir())

    plan.kml_path = str(kml_path)
    plan.gpx_path = str(gpx_path)
    db.commit()
    db.refresh(plan)

    return plan


# ---------------------------------------------------------------------------
# Validate plan
# ---------------------------------------------------------------------------


@router.post("/{plan_id}/validate", response_model=ValidationOut)
def validate_mission_plan(plan_id: int, db: DBSession = Depends(get_db)):
    plan = db.query(MissionPlan).filter(MissionPlan.id == plan_id).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not plan.lanes_geojson:
        raise HTTPException(status_code=422, detail="Plan has no lane geometry")

    config = get_config()

    result = validate_plan(
        lanes_geojson=plan.lanes_geojson,
        altitude_ft=plan.altitude_ft or 200,
        side_overlap=plan.side_overlap_pct or 0.7,
        forward_overlap=plan.forward_overlap_pct or 0.8,
        battery_range_m=config.battery_range_m,
    )

    rth_result = evaluate_rth_terrain_safety(
        lanes_geojson=plan.lanes_geojson,
        altitude_ft=plan.altitude_ft or 200,
        rth_altitude_ft=config.rth_altitude_ft,
        total_distance_m=plan.total_distance_m,
        battery_range_m=config.battery_range_m,
        mission_buffer_pct=config.mission_buffer_pct,
    )

    return ValidationOut(
        plan_id=plan_id,
        valid=result.valid and rth_result.valid,
        warnings=result.warnings + rth_result.warnings,
        violations=result.violations + rth_result.violations,
        info=rth_result.info,
    )


# ---------------------------------------------------------------------------
# Multi-battery segmentation
# ---------------------------------------------------------------------------


@router.get("/{plan_id}/segments", response_model=list[SegmentOut])
def get_plan_segments(plan_id: int, db: DBSession = Depends(get_db)):
    plan = db.query(MissionPlan).filter(MissionPlan.id == plan_id).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not plan.lanes_geojson:
        raise HTTPException(status_code=404, detail="Plan has no lane geometry")

    config = get_config()

    segments = segment_plan(
        lanes_geojson=plan.lanes_geojson,
        total_distance_m=plan.total_distance_m or 0,
        battery_range_m=config.battery_range_m,
    )

    out: list[SegmentOut] = []
    for seg in segments:
        # Names only: the segment KML/GPX download endpoints write the files on request.
        stem = _exports_dir() / f"plan_{plan.id}_seg_{seg.index}"
        out.append(
            SegmentOut(
                index=seg.index,
                from_lane=seg.from_lane,
                to_lane=seg.to_lane,
                distance_m=seg.distance_m,
                landing_wpt=list(seg.landing_wpt) if seg.landing_wpt else None,
                resume_wpt=list(seg.resume_wpt) if seg.resume_wpt else None,
                lanes_geojson=seg.lanes_geojson,
                kml_path=f"{stem}.kml",
                gpx_path=f"{stem}.gpx",
            )
        )

    return out


def _get_plan_segment(plan_id: int, segment_index: int, db: DBSession):
    plan = db.query(MissionPlan).filter(MissionPlan.id == plan_id).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not plan.lanes_geojson:
        raise HTTPException(status_code=404, detail="Plan has no lane geometry")

    segments = segment_plan(
        lanes_geojson=plan.lanes_geojson,
        total_distance_m=plan.total_distance_m or 0,
        battery_range_m=get_config().battery_range_m,
    )
    if segment_index < 0 or segment_index >= len(segments):
        raise HTTPException(status_code=404, detail="Segment not found")
    return plan, segments[segment_index]


# ---------------------------------------------------------------------------
# Gap-based re-fly plan
# ---------------------------------------------------------------------------


@router.post("/generate-from-gaps", response_model=GapPlanOut)
def generate_plan_from_gaps(body: PlanGenerateFromGapsIn, db: DBSession = Depends(get_db)):
    cov_run = db.query(CoverageRun).filter(CoverageRun.id == body.coverage_run_id).first()
    if not cov_run:
        raise HTTPException(status_code=404, detail="Coverage run not found")
    if not cov_run.gap_geojson:
        raise HTTPException(status_code=422, detail="Coverage run has no gap geometry")

    result = _plan_generation_or_422(
        generate_lawnmower_from_gaps,
        gap_geojson=cov_run.gap_geojson,
        altitude_ft=body.altitude_ft,
        side_overlap=body.side_overlap_pct,
        forward_overlap=body.forward_overlap_pct,
        terrain_follow=body.terrain_follow,
        edge_distance_m=body.edge_distance_m,
        edge_geojson=cov_run.target_area.geom_geojson if cov_run.target_area else None,
    )

    if result is None:
        raise HTTPException(status_code=422, detail="Could not generate plan from gap geometry")

    plan = MissionPlan(
        target_area_id=cov_run.target_area_id,
        altitude_ft=body.altitude_ft,
        side_overlap_pct=body.side_overlap_pct,
        forward_overlap_pct=body.forward_overlap_pct,
        lane_count=result["lane_count"],
        total_distance_m=result["total_distance_m"],
        batteries_estimated=result["batteries_estimated"],
        lanes_geojson=result["lanes_geojson"],
        lane_spacing_ft=None,
        coverage_run_id=cov_run.id,
    )
    db.add(plan)
    db.commit()
    db.refresh(plan)

    kml_path = write_kml(plan.id, result["lanes_geojson"], _exports_dir())
    gpx_path = write_gpx(plan.id, result["lanes_geojson"], _exports_dir())

    plan.kml_path = str(kml_path)
    plan.gpx_path = str(gpx_path)
    db.commit()
    db.refresh(plan)

    out = GapPlanOut.model_validate(plan)
    out.gaps = [
        GapCoverageOut(**gap)
        for gap in gap_coverage(cov_run.gap_geojson, plan.lanes_geojson, body.altitude_ft)
    ]
    return out


# ---------------------------------------------------------------------------
# KML / GPX downloads
# ---------------------------------------------------------------------------


@router.get("/{plan_id}/segments/{segment_index}/kml")
def download_segment_kml(plan_id: int, segment_index: int, db: DBSession = Depends(get_db)):
    plan, segment = _get_plan_segment(plan_id, segment_index, db)
    kml_file = write_kml(
        plan.id, segment.lanes_geojson, _exports_dir(), suffix=f"_seg_{segment.index}"
    )
    return FileResponse(
        str(kml_file),
        media_type="application/vnd.google-earth.kml+xml",
        filename=f"plan_{plan_id}_seg_{segment.index}.kml",
    )


@router.get("/{plan_id}/segments/{segment_index}/gpx")
def download_segment_gpx(plan_id: int, segment_index: int, db: DBSession = Depends(get_db)):
    plan, segment = _get_plan_segment(plan_id, segment_index, db)
    gpx_file = write_gpx(
        plan.id, segment.lanes_geojson, _exports_dir(), suffix=f"_seg_{segment.index}"
    )
    return FileResponse(
        str(gpx_file),
        media_type="application/gpx+xml",
        filename=f"plan_{plan_id}_seg_{segment.index}.gpx",
    )


@router.get("/{plan_id}/kml")
def download_kml(plan_id: int, db: DBSession = Depends(get_db)):
    plan = db.query(MissionPlan).filter(MissionPlan.id == plan_id).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not plan.kml_path:
        raise HTTPException(status_code=404, detail="KML file not available")
    kml_file = Path(plan.kml_path).resolve()
    if not kml_file.exists():
        raise HTTPException(status_code=404, detail="KML file not found on disk")
    return FileResponse(
        str(kml_file),
        media_type="application/vnd.google-earth.kml+xml",
        filename=f"plan_{plan_id}.kml",
    )


@router.get("/{plan_id}/gpx")
def download_gpx(plan_id: int, db: DBSession = Depends(get_db)):
    plan = db.query(MissionPlan).filter(MissionPlan.id == plan_id).first()
    if not plan:
        raise HTTPException(status_code=404, detail="Plan not found")
    if not plan.gpx_path:
        raise HTTPException(status_code=404, detail="GPX file not available")
    gpx_file = Path(plan.gpx_path).resolve()
    if not gpx_file.exists():
        raise HTTPException(status_code=404, detail="GPX file not found on disk")
    return FileResponse(
        str(gpx_file),
        media_type="application/gpx+xml",
        filename=f"plan_{plan_id}.gpx",
    )