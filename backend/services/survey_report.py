from __future__ import annotations

import base64
import io
import json
import logging
from datetime import UTC, date, datetime
from html import escape as esc
from pathlib import Path

from PIL import Image as Picture
from PIL import ImageOps
from sqlalchemy.orm import Session as DBSession

from backend.db.models import Annotation, Image, Reconstruction
from backend.db.models import Session as SessionModel
from backend.services.preflight_quality import build_preflight_quality_report
from backend.services.reconstruction.paths import stored_thumbnail
from backend.services.session_list import first_photos

logger = logging.getLogger(__name__)


def build_survey_report(session_id: int, db: DBSession) -> dict:
    """Assemble a professional survey report from session metadata, preflight
    quality summaries, coverage data, annotations/measurements, and
    reconstruction metrics.

    Returns a structured JSON report with an ``html`` field containing a
    self-contained HTML document suitable for download or printing.
    """
    session = db.query(SessionModel).filter(SessionModel.id == session_id).first()
    if not session:
        raise ValueError(f"Session {session_id} not found")

    # Gather all source data -------------------------------------------------
    images = db.query(Image).filter(Image.session_id == session_id).all()

    reconstructions = (
        db.query(Reconstruction)
        .filter(Reconstruction.session_id == session_id)
        .order_by(Reconstruction.id.desc())
        .all()
    )

    # Annotations across all reconstructions
    rec_ids = [r.id for r in reconstructions]
    annotations: list[Annotation] = []
    if rec_ids:
        annotations = (
            db.query(Annotation)
            .filter(Annotation.reconstruction_id.in_(rec_ids))
            .all()
        )

    # Preflight / quick-quality
    try:
        preflight = build_preflight_quality_report(session_id, db)
    except ValueError:
        preflight = None

    # Report timestamp
    generated_at = datetime.now(UTC).isoformat()

    # Build structured report -------------------------------------------------
    report: dict = {
        "report_type": "survey-report",
        "version": "1.0",
        "generated_at": generated_at,
        "session": _session_section(session, images),
        "frame_summary": _frame_summary_section(images),
        "quality_assessment": _quality_section(preflight),
        "coverage": _coverage_section(preflight),
        "reconstructions": _reconstructions_section(reconstructions),
        "annotations": _annotations_section(annotations),
        "html": _render_html(
            session, images, preflight, reconstructions, annotations,
            _figure(session_id, images, reconstructions, db),
        ),
    }
    return report


# ------------------------------------------------------------------ sections


def _session_section(session: SessionModel, _images: list[Image]) -> dict:
    return {
        "id": session.id,
        "name": session.name,
        "folder_path": session.folder_path,
        "imported_at": session.imported_at.isoformat() if session.imported_at else None,
        "photo_count": session.photo_count,
        "usable_count": session.usable_count,
        "notes": session.notes,
    }


def _frame_summary_section(images: list[Image]) -> dict:
    # One code path for every session: a session with no frames must return the
    # same keys (zero counts, no camera) so the JSON, HTML and PDF renderers can
    # read the section without special-casing it.
    usable = [img for img in images if img.usable]
    flag_counts: dict[str, int] = {}
    for img in images:
        flag_counts[img.flag or "unknown"] = flag_counts.get(img.flag or "unknown", 0) + 1

    # Camera info from first image with data
    camera_info = {}
    for img in images:
        if img.camera_make or img.camera_model:
            camera_info = {
                "make": img.camera_make,
                "model": img.camera_model,
                "width": img.width,
                "height": img.height,
                "focal_length_mm": img.focal_length_mm,
            }
            break

    return {
        "total": len(images),
        "usable": len(usable),
        "quality_breakdown": flag_counts,
        "camera": camera_info if camera_info else None,
        "gps_present": sum(
            1 for img in images
            if img.latitude is not None and img.longitude is not None
        ),
    }


def _quality_section(preflight: dict | None) -> dict:
    if preflight is None:
        return {"available": False, "reason": "preflight check could not run"}

    q = preflight.get("quality", {})
    g = preflight.get("gps", {})
    t = preflight.get("timestamps", {})

    return {
        "available": True,
        "safe_to_reconstruct": preflight.get("safe_to_reconstruct"),
        "recommended_action": preflight.get("recommended_action"),
        "warnings": preflight.get("warnings", []),
        "gps": {
            "missing_frames": g.get("missing", 0),
            "completeness_pct": g.get("completeness_pct", 0),
        },
        "timestamps": {
            "missing": t.get("missing", 0),
            "completeness_pct": t.get("completeness_pct", 0),
            "duplicate_groups": t.get("duplicate_groups", 0),
            "gap_count": t.get("gap_count", 0),
        },
        "optical_quality": {
            "blur_pct": q.get("blur_pct", 0),
            "dark_pct": q.get("dark_pct", 0),
            "bright_pct": q.get("bright_pct", 0),
        },
    }


def _coverage_section(preflight: dict | None) -> dict:
    if preflight is None:
        return {"available": False}

    c = preflight.get("coverage", {})
    return {
        "available": True,
        "footprint_count": c.get("footprint_count", 0),
        "coverage_pct": c.get("footprint_coverage_pct", 0),
        "estimated_overlap_pct": c.get("estimated_overlap_pct"),
        "union_area": c.get("union_area", 0),
        "summed_footprint_area": c.get("summed_footprint_area", 0),
        "warnings": c.get("warnings", []),
    }


def _reconstructions_section(reconstructions: list[Reconstruction]) -> list[dict]:
    result: list[dict] = []
    for rec in reconstructions:
        metrics = {}
        if rec.training_metrics:
            try:
                metrics = {"iterations": json.loads(rec.training_metrics)}
            except (json.JSONDecodeError, TypeError):
                metrics = {}

        artifacts = {}
        for field in (
            "splat_path", "splat_preview_path", "splat_medium_path",
            "pointcloud_path", "mesh_glb_path", "mesh_obj_path",
            "flythrough_path", "coverage_gaps_path",
        ):
            val = getattr(rec, field, None)
            if val:
                artifacts[field] = val

        result.append({
            "id": rec.id,
            "status": rec.status,
            "preset": rec.preset,
            "frames_used": rec.frames_used,
            "frames_registered": rec.frames_registered,
            "gaussian_count": rec.gaussian_count,
            "psnr": rec.psnr,
            "ssim": rec.ssim,
            "mesh_status": rec.mesh_status,
            "flythrough_status": rec.flythrough_status,
            "started_at": rec.started_at.isoformat() if rec.started_at else None,
            "completed_at": rec.completed_at.isoformat() if rec.completed_at else None,
            "duration_s": rec.duration_s,
            "artifacts": artifacts,
            "training_metrics": metrics,
        })
    return result


def _annotations_section(annotations: list[Annotation]) -> list[dict]:
    return [
        {
            "id": a.id,
            "reconstruction_id": a.reconstruction_id,
            "label": a.label,
            "lat": a.lat,
            "lon": a.lon,
            "alt_m": a.alt_m,
            "color": a.color,
            "created_at": a.created_at.isoformat() if a.created_at else None,
        }
        for a in annotations
    ]


# ------------------------------------------------------------------- HTML

_STATES = {
    "complete": "Complete", "failed": "Failed", "cancelled": "Cancelled", "archived": "Archived",
}
_FLAGS = {
    "dark": "Too dark", "bright": "Too bright", "no_gps": "Without GPS", "unscored": "Not checked",
}
_RESULTS = {"yes": "No problem found.", "caution": "Check this.", "no": "Problem found."}


def _day(moment: datetime | date) -> str:
    return f"{moment.day} {moment:%b %Y}"


def _flight_days(images: list[Image]) -> str:
    # A time without a zone is the camera's own, so its day needs no conversion.
    days = sorted({
        (img.timestamp if img.timestamp_has_zone is False else img.timestamp.astimezone()).date()
        for img in images
        if img.timestamp
    })
    if not days:
        return ""
    return f"Photos taken {' to '.join(_day(day) for day in dict.fromkeys((days[0], days[-1])))}."


def _took(seconds: float | None) -> str:
    if seconds is None:
        return "—"
    if seconds < 60:
        return f"{round(seconds)} s"
    hours, minutes = divmod(round(seconds / 60), 60)
    return f"{hours} h {minutes} min" if hours else f"{minutes} min"


def _picture_data(path: Path) -> str | None:
    """The picture as text, small enough to travel inside the page."""
    try:
        if not path.is_absolute() or path.is_symlink():
            raise OSError("not a file of its own")
        with Picture.open(path) as img:
            img.thumbnail((1600, 1600))
            out = io.BytesIO()
            ImageOps.exif_transpose(img).convert("RGB").save(out, "JPEG", quality=80)
    except (OSError, ValueError, Picture.DecompressionBombError) as exc:
        logger.warning("The report goes without a picture: %s", exc)
        return None
    return base64.b64encode(out.getvalue()).decode()


def _figure(
    session_id: int, images: list[Image], reconstructions: list[Reconstruction], db: DBSession
) -> str:
    """The newest scene, or else the first photo."""
    choices = []
    for rec in reconstructions:
        if rec.status == "complete" and rec.thumb_path:
            placed = (
                f": {rec.frames_registered} of {rec.frames_used} photos placed"
                if rec.frames_registered is not None else ""
            )
            choices.append((stored_thumbnail(rec.thumb_path), f"Run {rec.id}, {rec.preset}{placed}."))
    first, _taken_at = first_photos(db, [session_id]).get(session_id, (None, None))
    for img in images:
        if img.id == first:
            choices.append((Path(img.filepath), "The first photo."))
            choices.append((img.thumb_path and stored_thumbnail(img.thumb_path), "The first photo."))
    for path, words in choices:
        if path and (data := _picture_data(path)):
            return (
                f'<figure><img src="data:image/jpeg;base64,{data}" alt="">'
                f"<figcaption>{esc(words)}</figcaption></figure>"
            )
    return ""


def _facts(rows: list[tuple[str, object]]) -> str:
    return "<dl>" + "".join(f"<dt>{esc(k)}</dt><dd>{esc(str(v))}</dd>" for k, v in rows) + "</dl>"


def _table(name: str, heads: list[str], rows: list[list[object]]) -> str:
    head = "".join(f"<th>{esc(h)}</th>" for h in heads)
    body = "".join(
        "<tr>" + "".join(f"<td>{esc(str(cell))}</td>" for cell in row) + "</tr>" for row in rows
    )
    return (
        f'<div class="wide" role="region" tabindex="0" aria-label="{esc(name)}">'
        f"<table><tr>{head}</tr>{body}</table></div>"
    )


def _render_html(
    session: SessionModel,
    images: list[Image],
    preflight: dict | None,
    reconstructions: list[Reconstruction],
    annotations: list[Annotation],
    figure: str,
) -> str:
    """The report as one page, black on white, that loads nothing from elsewhere."""
    frames = _frame_summary_section(images)
    check = _quality_section(preflight)
    coverage = _coverage_section(preflight)
    camera = frames["camera"] or {}
    name = esc(session.name or f"Session {session.id}")

    if check["available"]:
        gps, times, light = check["gps"], check["timestamps"], check["optical_quality"]
        findings = "".join(f"<li>{esc(warning)}</li>" for warning in check["warnings"])
        check_html = (
            f"<p><strong>{_RESULTS.get(check['safe_to_reconstruct'], '')}</strong> "
            f"{esc(check['recommended_action'] or '')}</p>"
            + (f"<ul>{findings}</ul>" if findings else "")
            + "<p>In numbers, for the photos that are used:</p>"
            + _facts([
                ("Photos with GPS", f"{gps['completeness_pct']:g}%"),
                ("Photos with a time", f"{times['completeness_pct']:g}%"),
                ("Groups with the same time", times["duplicate_groups"]),
                ("Gaps in time", times["gap_count"]),
                ("Blurry", f"{light['blur_pct']:g}%"),
                ("Too dark", f"{light['dark_pct']:g}%"),
                ("Too bright", f"{light['bright_pct']:g}%"),
            ])
        )
    else:
        check_html = "<p>The check of the photos could not run.</p>"

    photos_html = _facts([
        ("Photos", frames["total"]),
        ("Used", frames["usable"]),
        ("With a position", frames["gps_present"]),
        *(
            (_FLAGS.get(flag, flag.capitalize()), count)
            for flag, count in sorted(frames["quality_breakdown"].items())
        ),
        *([("Camera", " ".join(filter(None, (camera["make"], camera["model"]))))] if camera else []),
        *([("Imported", _day(session.imported_at.astimezone()))] if session.imported_at else []),
    ])
    if not images:
        photos_html += "<p>No photos in this session.</p>"

    overlap = coverage.get("estimated_overlap_pct")
    coverage_html = _facts([
        ("Photos with a known place on the ground", f"{coverage['coverage_pct']:g}%"),
        ("Overlap, estimated", "Not known" if overlap is None else f"{overlap:g}%"),
    ]) if coverage["available"] else "<p>No coverage is known.</p>"

    runs_html = _table(
        "Runs",
        ["Run", "State", "Photos", "Placed", "Gaussians", "PSNR", "SSIM", "Took"],
        [
            [
                f"{rec.id}, {rec.preset}",
                "Camera positions only"
                if rec.step == "colmap_only" and rec.status == "complete"
                else _STATES.get(rec.status, "Not finished"),
                rec.frames_used,
                "—" if rec.frames_registered is None else rec.frames_registered,
                f"{rec.gaussian_count:,}" if rec.gaussian_count else "—",
                "—" if rec.psnr is None else f"{rec.psnr:.2f} dB",
                "—" if rec.ssim is None else f"{rec.ssim:.4f}",
                _took(rec.duration_s),
            ]
            for rec in reconstructions
        ],
    ) if reconstructions else "<p>No run yet.</p>"

    notes_html = _table(
        "Notes in the 3D scene",
        ["Note", "Latitude", "Longitude", "Height"],
        [[a.label, f"{a.lat:.6f}", f"{a.lon:.6f}", f"{a.alt_m:.2f} m"] for a in annotations],
    ) if annotations else "<p>No notes.</p>"

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Survey report: {name}</title>
<style>
  body {{ font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
         max-width:820px; margin:0 auto; padding:32px 24px; color:#000; background:#fff; }}
  h1 {{ font-size:28px; line-height:1.2; margin:0 0 4px; overflow-wrap:anywhere; }}
  h2 {{ font-size:18px; margin:28px 0 12px; border-top:1px solid #bbb; padding-top:16px; break-after:avoid; }}
  p, ul {{ margin:0 0 12px; }}
  ul {{ padding-left:20px; }}
  figure {{ margin:20px 0 0; break-inside:avoid; }}
  img {{ display:block; max-width:100%; max-height:460px; }}
  figcaption, footer {{ font-size:13px; color:#444; margin-top:8px; }}
  dl {{ display:grid; grid-template-columns:minmax(0,2fr) minmax(0,3fr); gap:4px 16px; margin:0 0 12px; }}
  dt {{ color:#444; }}
  dd {{ margin:0; overflow-wrap:anywhere; }}
  .wide {{ overflow-x:auto; }}
  table {{ border-collapse:collapse; width:100%; }}
  th, td {{ padding:6px 16px 6px 0; text-align:left; border-bottom:1px solid #bbb; }}
  th {{ font-size:13px; font-weight:600; color:#444; }}
  tr {{ break-inside:avoid; }}
  footer {{ margin-top:36px; border-top:1px solid #bbb; padding-top:12px; }}
  @media print {{ body {{ padding:0; }} .print-hint {{ display:none; }} }}
</style>
</head>
<body>
<main>
<h1>{name}</h1>
<p>{_flight_days(images)} Survey report made {_day(datetime.now())}.</p>
{figure}

<h2>Check of the photos</h2>
{check_html}

<h2>Photos</h2>
{photos_html}

<h2>Coverage</h2>
{coverage_html}

<h2>Runs</h2>
{runs_html}

<h2>Notes in the 3D scene</h2>
{notes_html}
</main>

<footer>
  <p>Made with Telemetry Frame Mapper.</p>
  <p class="print-hint">To keep this report as a PDF, print it and choose "Save as PDF".</p>
</footer>
</body>
</html>"""
