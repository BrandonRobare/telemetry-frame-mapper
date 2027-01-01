# Telemetry Frame Mapper — User Manual

A complete pipeline that turns a DJI drone video into GPS-registered, explorable
3D — geotagged frames, coverage maps, mission plans, and gaussian-splat
reconstructions, with WebODM/OpenDroneMap-ready output at every step.

This manual covers **what the tool can do**, **how data flows through it**, and
**how the gaussian-splat trainer works**. For installation see
[INSTALL.md](INSTALL.md) and [SETUP.md](SETUP.md); for a guided first run see
[WORKFLOW.md](WORKFLOW.md); for error messages see
[TROUBLESHOOTING.md](TROUBLESHOOTING.md).

---

## 1. Capabilities

The project is a monorepo with three independently usable components.

### CLI — `drone-video-geotagger`

A standalone command-line geotagging tool. Given a DJI video and a folder of
extracted JPG frames, it writes GPS EXIF tags into the frames so any
photogrammetry tool (WebODM, OpenDroneMap, COLMAP) can ingest them.

- Extracts the DJI telemetry track (SRT) from the MP4 with `ffmpeg`, or reads an
  existing `.srt` you supply.
- Parses DJI SRT into GPS fixes and interpolates latitude, longitude, and
  relative height for every frame's timestamp.
- Computes absolute altitude as `takeoff altitude (ASL) + relative height`.
- Writes GPS EXIF tags with `exiftool` (copies by default, or in place with `--in-place`).
- Emits an audit CSV (`frame_geotags.csv`) and the generated ExifTool argument
  file for inspection.
- WSL-aware path handling for `.exe` binaries on Windows.

### Backend — FastAPI service

A local REST API (binds to localhost, self-documented at `/docs`) covering
ingest, analysis, planning, reconstruction, and export.

- **Import & quality:** session import; per-image sharpness and brightness
  scoring (OpenCV); DJI XMP parsing for relative altitude, yaw, and gimbal pitch.
- **Session organization:** tags (short labels, max 40 chars) and free-text
  notes per session via `PATCH /sessions/{id}`; edit them under **Notes and tags**
  on **Overview** and filter the sessions by tag on **Projects**. There, the three
  dots on a session open a window with its tags, its project, a zip file of it and
  **Delete**. **Select** ticks several sessions for the same window; what could not
  be changed is named, with the reason. Deletion requires typing the exact value
  `DELETE` and uses the same cleanup path for one session as for several.
- **Geometry & coverage:** ground-footprint computation (Shapely/UTM from
  altitude + heading); coverage analysis against drawn target areas with gap and
  overlap detection.
- **Mission planning.** The Plan map shows the connections between survey lanes.
  The route can follow the polygon boundary, including edges around holes,
  unless you set a distance from the edge (below). If a connection crosses between disconnected
  areas, review the lane numbers in the Plan warning and the corresponding KML
  line or GPX departure point. The API lists the zero-based departure lanes in
  `outside_transits`. Regenerate older plans and replace old exports before use.
  Battery estimates include the horizontal route distance and use the configured
  range. Each segment keeps its survey lanes intact, even when one lane alone
  exceeds that range. Check the return path and reserve separately.
- **Distance from edge.** Set this on **Plan**, in metres (`edge_distance_m`
  in the API), to keep lanes and connections at least that far inside the area you
  drew and away from its holes. It is 0 by default, which lets the route run along
  the edge. It is measured on the ground along the planned line, so allow for GPS
  drift and wind when you choose it. It is not the **Reserve** in Settings,
  which is spare battery. Ground near the edge gets fewer photos, or none, and an
  arm narrower than twice the distance gets no lanes. If the distance splits the
  area, the pieces are planned separately and each crossing between them is
  flagged: **only flagged crossings may come closer to the edge**, so review them
  before flight. Parts left with no lanes are listed. If nothing is left to fly, no
  plan is made. Flights to the first lane, between batteries and back home are not
  part of the plan and are not checked. A re-fly plan measures the distance from the
  drawn area, not from each gap, so a small gap in the middle is still flown and a
  gap beside the edge may stay partly uncovered.
- **Follow terrain.** Tick this on **Plan** (`terrain_follow` in the API) to
  keep the set height above the ground. It is off by default. It needs a GeoTIFF
  terrain model, named in the `TERRAIN_DEM_PATH` environment variable, with
  heights in **metres above sea level**. The height unit is not checked, so a
  model in feet gives badly wrong altitudes. The route is sampled about every
  10 m, and the KML and GPX files carry those points as metres **above sea level,
  not above takeoff**. Check how your flight app reads them before flying. If any
  sampled point has no elevation, no plan is made. The model describes the ground:
  it does not necessarily include trees, wires or buildings. Estimated distance
  and batteries count horizontal distance only, not climbing.
- **Fly the gaps again.** This section of **Plan** makes a plan over what a
  session's photos left uncovered. Choose the session at the top and press
  **Check coverage** in **View > Map**. **Plan** then names the session and the
  share that its newest check found covered, and **Re-fly** makes the plan and
  moves the map to it. Without a check, or without gaps, the button is off and the
  reason stands beside it. The plan lists each gap's area and the share of it under
  the planned lanes. A lane counts as a strip as wide as one photo on the ground
  at the set altitude, ending where the lane ends. Transits between lanes are not
  counted. It is a plan estimate, not a check of what was photographed.
- **Flight-log sync:** upload a supported telemetry CSV, preview timing deltas, then
  match positions to frames. Supported header contracts are DJI FlightRecord
  (`time(millisecond)`, `OSD.latitude`, `OSD.longitude`, optional
  `OSD.altitude[m]`), Autel (`Time(ms)`, `Latitude`, `Longitude`, `Altitude(m)`),
  Parrot fdr-lite (`time`, `latitude`, `longitude`, `altitude`), and ArduPilot
  MAVExplorer POS (`timestamp`, `TimeUS`, `Lat`, `Lng`, `Alt`). CSV uploads with
  missing or unrecognized coordinate headers are rejected; this app does not
  fabricate a position. A log whose clock counts from the start of the flight
  (timestamps before 2000-01-01) is anchored to the start time a DJI binary log
  records, or to the optional **Flight start (UTC)** field under **Frames > GPS Sync** (sent as
  `start_time`, ISO 8601, UTC unless an offset is given); without one the upload is
  rejected, with the reason shown at that field, rather than placed in 1970. Points at
  (0, 0), the receiver's no-fix placeholder, never feed matching, and applying a
  sync recomputes the footprint of every frame it repositions.
  Photo times are converted to UTC on import when the photo records its time zone or
  GPS time. Otherwise the camera's local time is kept, and **GPS Sync** asks for
  the difference to UTC as the time offset. Photos imported before this was added keep
  their stored times; import them again to have the time zone read.
- **Battery/flight records:** per-session operator field records
  (`/sessions/{id}/flight-entries`) — battery ID, start/end charge %, flight
  duration (derived from flight-log telemetry when omitted), and notes.
- **Defect flagging:** per-session defect records (`/sessions/{id}/defects`) —
  category (crack, corrosion, vegetation, water damage, missing material,
  other), optional severity (low/medium/high) and note, linked to one or more
  source photos (which carry the GPS coordinates). Flagged under **Frames**;
  listed per-session under **Overview > Log**.
- **Reconstruction jobs:** COLMAP structure-from-motion plus gaussian-splat
  training, run as cancellable background jobs with live progress and logs.
- **Geo-registration:** a COLMAP↔UTM similarity transform, solved in-process from
  per-image camera centres and their EXIF GPS, so reconstructions carry real-world
  coordinates. It can fail: fewer than three usable GPS frames, or a near-collinear
  flight line, leaves the reconstruction **not georeferenced** rather than storing a
  placeholder. Exports then carry a local frame with no CRS, and GPS-dependent viewer
  features stay disabled.
- **Exports:** WebODM georeferencing CSV-only zip, GeoJSON, LAS 1.4 point cloud, optional SuGaR mesh
  (GLB/OBJ/MTL), and flythrough video.
- **Cesium 3D Tiles share bundle:** `POST /export/reconstructions/{id}/share-bundle` writes a real,
  geo-referenced 3D Tiles 1.1 `tileset.json` (loadable directly in CesiumJS) alongside the manifest
  and viewer page. The root tile's ECEF `transform` places the mesh (which stays in COLMAP's frame)
  through the reconstruction's solved COLMAP→UTM geo-transform; `boundingVolume.region` comes from
  the image GPS bounds. When a mesh GLB is available it's bundled and referenced as tile content,
  otherwise the tileset still carries the region/transform with no content. `tileset.json` is
  included only for a georeferenced reconstruction: for one that is **not georeferenced** the
  bundle still ships the manifest, viewer page and artifacts, with the manifest's
  `cesium.tileset_json` set to `null` and a `tileset_omitted_reason`, rather than a model placed at
  a guessed position. Placement is as good as the GPS fit (`rmse_m` in the geo-transform), not a
  substitute for ground control.
- **Cesium ion publishing:** with an explicitly enabled `cesium_ion` configuration and a token held
  only in its named environment variable, `POST /export/reconstructions/{id}/cesium-ion` uploads
  that existing share bundle and returns the ion asset ID; a reconstruction that is not
  georeferenced has nothing to place and is refused with `422`. See [CESIUM-ION.md](CESIUM-ION.md).
- **Session archive/restore:** `POST /sessions/{id}/archive` bundles a session's
  full DB state (images, flight logs, reconstructions with lineage,
  measurements, annotations, defects, etc.) plus its artifact files into one
  `.zip`, for moving a session to another machine without manual filesystem
  surgery. `POST /sessions/restore` (given the zip's path) recreates it as a
  brand-new session with fresh IDs — it never overwrites an existing session,
  and any reconstruction lineage (`parent_reconstruction_id`) is remapped to
  the new IDs or dropped if the parent isn't in the bundle.
- **Compact web `.splat` export:** `POST /export/reconstructions/{id}/splat?preset=web|preview|medium`
  writes a dependency-free, 32-bytes-per-gaussian `.splat` (the antimatter15
  gsplat web-viewer format) — no Node/`splat-transform` binary required.
  Higher-order SH is dropped and the DC term is baked into a flat RGBA byte
  per gaussian (that *is* the web/SH-quantization compaction); opacity is
  sigmoid-activated to alpha, log-space scale is exponentiated, and gaussians
  are written sorted by opacity descending. `preview`/`medium` additionally
  prune by opacity keep-ratio (10%/50%) before writing.
- **Optional splat processing** is available through the API in a source checkout.
  Install Node.js 22 or newer with npx, run `npm ci --prefix tools/splat-transform`
  once from the repository root, then check `GET /reconstruction/splat-transform-available`.
  The backend uses the locked installation offline. Desktop bundles and Docker
  omit this tool. Clients should hide these two actions when `available` is false.
  Both operations require a completed reconstruction with a PLY. Each writes a
  separate file and replaces its previous export only after validation.
  - `POST /reconstruction/{id}/splat-transform-cleanup` removes invalid Gaussians
    and writes a standard 3DGS PLY. The default `opacity_floor` is 0.01 on the
    linear scale. Use a value strictly between 0 and 1. Set it to 0 or `null`
    to disable that filter. Set `sh_bands` to the highest spherical harmonic degree to keep
    (0–3, default 0 for DC only), or `null` to keep all. Morton ordering runs by
    default (`morton` set to `true`). Optional `decimate` is the fraction to keep
    after filtering and ordering, greater than 0 and at most 1. Decimation runs on the CPU.
    For example,
    `{"sh_bands": 1, "decimate": 0.5}` keeps half the filtered Gaussians.
  - `POST /reconstruction/{id}/splat-transform-compress` accepts `format` values
    `spz` (default), `sog` and `compressed.ply`. SOG uses the CPU. Its optional
    `quality` sets the SH compression iterations (1–100, default 10).
    Sending `quality` with SPZ or compressed PLY returns HTTP 422.
- **System reporting:** CPU/RAM and optional CUDA utilisation/VRAM telemetry, plus
  structured accelerator kind/device/splat-backend usability and per-tool status.
  Unavailable tools show only guidance compatible with the detected accelerator;
  unsupported backends explain the constraint instead of offering a broken command.

### Frontend — React web app

One bar runs along the top of every screen. From left to right:

- **The session**: its name, which is also the list to choose another one, and below it what
  state it is in ("No run yet", "Building the scene, 40%", "Scene ready", "Last run failed").
- **The session's five places**: **Overview**, **Frames**, **Reconstruct**, **View** and **Export**.
- **The app's places**: **Projects**, **Plan**, **Activity** and **Settings**, plus **Import**.
  In a window 1240 px wide or less they are in **Menu**.
- **The next step** for the session, as a button. It is not there on the screen it would open.

In a window 820 px wide or less the five places are along the bottom, and **Menu** also lists the
project's sessions with their pictures. In a very low window (a
phone on its side, or a page zoomed to 400%) the page scrolls as a whole, bar included.

Some places hold a second screen, which a button with its name opens; the arrow at its top left
leads back. View has a switch between the scene, the map and both.

**Projects** shows every session as a large picture with its name and state: its newest 3D scene, or
one of its photos. Above the pictures you choose or create a project, search the names, notes, tags,
logs and defects, and filter by kind and tag.

The address carries the project, session and screen (`?project=1&session=4&view=frames`),
and the app remembers the last selection in this browser. Old `?tab=` links still work.

| New place | Former tab | What it does |
|-----------|------------|--------------|
| **Projects** | (top bar) | Every session as a picture; projects, search, tags, changing several sessions at once |
| **Session > Overview** | Overview | The session's 3D scene, or a photo until there is one, with some of its photos below. Beside it: what each step came to and what comes next, the photo check, notes and tags |
| **Session > Overview, Open the log** | Session Log | The defects as pictures (category, severity, photo number, note), the batteries (charge at the start and the end, time, note), notes and tags, and what happened from the first photo to the last run |
| **Session > Frames** | Review | The photos, as many as fit, and beside them everything about the selected one: quality, place, COLMAP's error, whether a run uses it, and its defects. Several can be changed at once; see below |
| **Session > Frames, GPS Sync** | GPS Sync | Gives photos without a location one from a DJI flight log (.csv): choose the log, correct the time offset, read which photo gets which time, then apply |
| **Session > Reconstruct** | Reconstruct | Start a run, follow it, and read what each finished one made. See **Reconstruct** below |
| **Session > View, Map** | Map | A dot for every photo on a satellite map, with switches for footprints, coverage and slope, and a card with the chosen photo. During an import the footprints appear as the photos come in; coverage is worked out only when you press **Check coverage**. See **View** below |
| **Session > View, Scene** | Splat Viewer | The 3D scene, with tools to measure and annotate, notes and measurements, the runs with their training curves, coverage gaps, semantic labels, flythrough and presentation. See **View** below |
| **Session > View, Side by side** | (the Split View button) | The scene and the map together; the map follows the 3D camera. Below 768 px wide they stack |
| **Session > Export** | Export | Every file the session can give, in one list, with the survey report and the share links. See **Export** below |
| **Projects, Compare** | Compare | Voxel change detection between two reconstructions of the same site (both must be georeferenced; otherwise the request is refused with `422`), plus a selected-project trend table of existing session quality, coverage, and completed-reconstruction metrics. `—` means a metric has not yet been recorded. **Saved comparisons** opens earlier comparisons and lets you delete ones that block deleting a session, project or reconstruction. |
| **Plan** | Plan | Target-area drawing, lawnmower plan generation, a plan over the gaps of a coverage check, KML/GPX export, shutter-interval calculator (photo spacing and timed-shot interval from speed, altitude, overlap, and camera FOV); plan validation includes RTH/terrain sanity checks (return-path terrain clearance, cruise-below-terrain, battery-reserve distance) when a DEM is configured |
| **Plan, Checklist** | Field Checklist | Pre-flight and post-flight operator reminders — checkboxes for defaults (batteries charged, SD card formatted, propellers inspected, firmware/RTH height set, GPS lock, takeoff altitude recorded; video+SRT copied, frames extracted, battery state noted), plus custom items you add/remove and a reset-checks action. Saved to this browser's local storage — no session or backend involved |
| **Activity** | Jobs | Every run with its picture, session, state and times, the running ones first. A run opens to its settings, its saved log and, if it failed or was cancelled, its full error and **Start again**, which reuses the same photos and preset with your current Settings. Beside the runs: how busy this computer is, and which programs are missing, with the command that installs each on it. When a run ends, a message names its session and the result (also outside the browser when the tab is hidden and you allowed notifications) |
| **Settings** | Settings | **General** (theme, first screen, map picture, folders), **Import** (kinds of files, limits for blurry, dark and bright), **Plan** (the drone's camera, battery, flight log), **Reconstruction**, **Training**, **Video and pictures**. You can change several sections and press **Save** once; **Undo changes** takes back what is not saved. What nothing reads yet stands under **Not used yet** |
| **Settings, Storage** | Storage | How much the app keeps in each folder, clearing out old files, single files, and whether the daily backup is on |

**Looking at photos and choosing them.** **Frames** fills the window with the photos. Beside them is
the selected one, large, with its quality, its place and height, whether a run uses it, and a form to
add a defect. On a phone it opens as a page of its own, and the phone's Back leads back.

- Click a photo to select it, with Shift to select up to it, with Ctrl or ⌘ to add it. **Select all** and
  **Select usable** take what the filter shows. On a phone, press **Select** first, then tap photos.
- **Used** and **Skipped**, **Flag** and **Tick for reconstruction** change every selected photo at once.
  **Undo** gives each photo its earlier mark back, and **Redo** makes the change again.
- By keyboard: the arrow keys move, Shift with an arrow selects on, Space adds or takes away, **S** skips
  or uses, **A** selects all, **U** selects the usable ones, Escape selects none.
- Enter, a double click or **Show full size** opens the original (JPEG or PNG; otherwise the small copy
  stays, with a note). The arrow keys step through the photos as filtered and sorted, Escape closes it.

### Reconstruct

The new run comes first: its photos, a check of them, the quality, an area drawn on **Plan** if the run is to use
only the photos of that area, and other sessions to merge with. While a run goes on, or after one failed, that run
stands there instead, with its step, its log and **Cancel run** or **Start again**, and **New run** opens below it.
Beside it is what the finished runs made: how many photos were placed and which were not, the error, the number of
Gaussians and the gaps. **Quality report** and **Control points** open more.

**Which photos a run uses.** A run uses the photos marked **Used**. If any photo is ticked **for
reconstruction**, it uses only the ticked ones that are also marked **Used**. A skipped photo is
crossed out and says why. The quality flag (Good, Blurry, No GPS) decides at import whether a photo is
used, and nothing after that. A target area chosen in Reconstruct narrows the photos further.

**Before you press Start run.** The line beside **Start run** says what the run will give. Without COLMAP it
cannot start, and the line has the install command. Without a splat trainer you get camera positions
only. With a remote worker, only the tools on that computer count. A warning appears if training would
need more than three quarters of this computer's memory for the pictures alone. On a Mac that is about
50 bytes per pixel after the preset's downscale: 200 photos of 12 megapixels need about 7 GB with Quick
and 28 GB with Full. The figure was measured with msplat 1.1.4 on an M5 with synthetic pictures.

**Photos left out of a run.** COLMAP uses one camera for the whole run, with the size of the first
photo by file name, and skips photos of any other size, such as portrait shots or another camera.
Reconstruct says before you start how many that is. Set them aside under Frames, or run them on their own.
After a run, **Photos placed** says how many photos have a position, for a merge in each session. A
long gap in a row means that a part may be missing from the scene; the same number spread out
hardly matters. "Partly complete" means that a merge placed no photo from one of its sessions.

### View

**View** has three panels, **Scene**, **Map** and **Side by side**. It opens on Scene when the
session has a finished scene and on Map otherwise. The scene or the map fills the window, and everything
else lies on it. Where there is little room, such as on a phone or beside the map, **Tools**, the run and
the notes are buttons, and each opens a panel at the bottom. Switching panels keeps the loaded
scene, the camera, a drawing in progress and the map position; leaving View releases them.

**Preview and full scene.** A scene opens as a preview. The line beside the run, at the bottom left, says
how much of the scene that is. **Load all**, with the size of the file on it, loads the rest into the
same view, and **Cancel** stops that. If it fails, the preview stays.

**While training.** While a run on this computer is training, a scene that is not already open
shows its still image instead of loading, because both use the GPU. **Open the scene anyway** loads
it. It opens by itself when training ends. Runs on a remote worker do not count.

**Measuring.** Measuring needs a scene with a proven scale and location (GPS or control points);
otherwise all measuring tools are off and the scene says so. Choose **Distance**, **Area**, **Profile**
or **Volume** and press the scene at each point. The panel for the tool says the value so far and has
**Undo point**, **Finish** and **Cancel**. A double-click on the last point also finishes, and a distance ends
with its second point. After a distance or an area, **Save** keeps it, with an optional name, in metres or
square metres. Profile and volume results cannot be saved, nor can a distance or area with a point on the
flat plane used when surface heights cannot be read. Tesla scenes offer no measuring.

**Notes and measurements** lists what was saved, together with the notes placed with **Annotate**. Press
one to turn the view to it, or its bin to delete it. **Export**, in the same panel, has the notes as
GeoJSON and the measurements as CSV or GeoJSON.

**Flythrough.** Press **Flythrough**, move the scene and press **Add this view**, at least twice. Then
**Preview** the flight, **Record in the browser**, or **Make video file (MP4)**, which needs an NVIDIA GPU.
Closing the panel keeps the views and does not stop a recording.

**Map.** Every photo with a location is a dot: white when the run uses it, dark when it does not, yellow
when it is chosen. Press a dot, or go through the photos with the arrows on the card. The card shows the
photo, its height, its sharpness and whether the run uses it, and **Open in Frames** goes to it there. The
switches show or hide the photos, their footprints, the coverage of an area and the slope of the ground.
On a phone they are under **Layers**. For coverage, choose an area drawn under **Plan** and press
**Check coverage**; gaps are yellow, and **Fly the gaps again** on **Plan** makes a plan over them. The slope
needs a surface model (DSM) of the scene, which so far only the API makes; see **API-only workflows**.

**Sessions without GPS.** When no photo in a session has a location, **View > Map** explains this
instead of showing an empty map and links to GPS Sync, Frames and the 3D scene.

**Photos with only a height above sea level.** A footprint needs the height above take-off. DJI
photos and frames made by the command line carry it. Other photos are only a dot on the map and do not
count towards coverage until a flight log adds the height under GPS Sync.

**Keyboard.** Tab to the 3D scene, then:

| Key | Action |
|-----|--------|
| Arrow keys | Orbit |
| Shift + arrow keys | Pan |
| + and − | Zoom |
| 0 | Return to the first view |
| Enter | With a tool active, place a point at the crosshair in the middle |
| Escape | Leave the tool |

Every note and measurement can be reached through its list, and every photo on the map through the
arrows on its card, so neither needs a mouse.

**Theme.** New installs start dark. **Settings**, **General**, **Theme** offers
**Dark**, **Light** and **As computer**, which follows the computer's own setting. The choice is kept
in this browser.

### Export

**Files from** at the top chooses the finished run. Below it is every file there is: the 3D scene, the point cloud,
the orthomosaic, the mesh, where each photo was taken, the footprints, the coverage and the table for WebODM. A
format that cannot be made is grey, with the reason beside it. A few have to be made first, such as the
orthomosaic, the mesh and the Potree files; their button says so, and the file stays afterwards.

**Survey report.** **Open or print** opens a few pages in black on white: a picture of the scene, the day of the
flight, the check of the photos, the coverage, the runs and the notes in the scene. For a PDF, print it and choose "Save as PDF".
**JSON** has the same for programs. The report loads nothing from the internet and can be sent as a file.

**Share link.** See [Sharing a reconstruction](#5-sharing-a-reconstruction). The scenes of a Tesla drive cannot be
exported or shared yet.

### Clearing out old files

**Settings**, **Storage**, **Clear out old files** makes room. Choose what (original photos, working files of finished
runs, or 3D scenes and the files made from them) and which of them, then press **Show what would go**. Nothing happens
before you have seen the list and confirmed it.

- **Old ones**, by days: original photos and scenes **move** to `exports/storage_archive`, which frees no space if
  exports is on the same disk. Working files are deleted; nothing needs them after a run.
- **All, on a full disk**: once the disk is as full as you say, everything of that kind is **deleted**, whatever its age.
  A session without its original photos cannot be run again.

### Mobile quick-check (PWA)

`/mobile` (or the `/m` shorthand) is a phone-sized, read-only view for an
operator glancing at their phone in the field — it bypasses the desktop
shell entirely. It shows:

- A list to choose the session (at first the newest).
- Where the session stands and what comes next, how many photos it has and how many
  are usable, and its coverage.
- The photo check, the same as on Overview (`/sessions/{id}/quick-report`):
  "Problem found", "Check this" or "No problem found", with the reason for it first.
- The five newest runs of the session, and what is running in other sessions.

Everything is read-only and reuses existing queries — no new endpoints.
`GET /` from a phone still opens the full desktop app.

The app is installable: `frontend/public/manifest.webmanifest` sets
`start_url` to `/mobile`, so "Add to Home Screen" opens straight to the
quick-check view. A minimal service worker (`frontend/public/sw.js`,
production-only) serves navigations network-first, so an installed app always
gets the current build and each successful load refreshes the cached shell;
the manifest and icons are served from that cache. Its cache is named after
the build version (handed to it as `/sw.js?v=<version>` at registration), so a
release installs a new worker and discards the previous shell.

**This is a navigation fallback, not an offline app.** With no connection the
worker returns the cached shell document, but the hashed JS/CSS chunks are
never cached, so a cold offline launch cannot boot the app. There is no API
caching and no offline data sync.

---

## 2. The data pipeline

There are two pipelines: the **CLI geotagging pipeline** (video → geotagged
frames) and the **reconstruction pipeline** (geotagged frames → 3D splat). They
chain end to end.

### 2a. CLI geotagging pipeline

```
DJI video.mp4
   │  ffmpeg: extract subtitle/telemetry stream (0:2) → flight.srt
   │          read creation_time → video start timestamp
   ▼
telemetry.py: parse SRT → TelemetryPoint[]  (time window + lat/lon/rel-alt)
   │          interpolate() linearly between fixes for any time offset
   ▼
frames.py:   glob *.jpg, read frame index (LAST number in filename),
   │          time = (index − start_number) / frame_rate,
   │          interpolate GPS, abs_alt = takeoff_alt + rel_alt → FrameTag[]
   ▼
exiftool.py: build one -Tag=value arg file, write GPS EXIF in a single call
   │
audit.py:    write frame_geotags.csv (index, time, lat/lon, alt, timestamp)
   ▼
<frames>_geotagged/  ← upload to WebODM, or import into the web app
```

Key rules:
- **Frame index = the last number in the filename**, so `frame_00042.jpg` and
  `DJI_0081_frame_42.jpg` both index as frame 42; files with no digits are
  skipped.
- **Frame time** is measured from `--start-number`, the number ffmpeg gave the
  first frame it wrote (default 1, ffmpeg's own default), not from whichever
  frame sorts first. Deleting frames, such as the take-off, moves no other frame.
- **Frame rate** is taken from `--frame-rate` if given, otherwise estimated from
  the telemetry duration and frame count (snapping to common rates). Estimation
  refuses gaps in the numbering, including frames missing before the first one,
  and asks for `--frame-rate` instead; so does telemetry with no duration.
- **`--takeoff-altitude`** is meters above sea level of the launch point, not
  flight height; the DJI telemetry height is relative and gets added on top.

### 2b. Reconstruction pipeline (backend)

Once geotagged frames are imported as a session, a reconstruction job runs these
stages in a background thread (`backend/services/reconstruction/`), reporting
progress from 0–100%:

```
selected frames
   │  write COLMAP workspace (images + PINHOLE cameras.txt)         ~2%
   ▼
COLMAP SfM:  feature_extractor → matcher → mapper →                10–95%
   │         model_converter
   │         → sparse/0 model (cameras, images, points3D)
   ▼
geo-transform: solve COLMAP→UTM similarity from frame GPS (may fail → not georeferenced)
   ▼
gsplat training (running_gsplat):  see §3                          95–99.5%
   │         → picture of the scene, from where one of its photos was taken
   ▼
LOD generation:  ply_io opacity-prune → _preview.ply (10%),        ~99.6%
   │              _medium.ply (50%)
   ▼
exports/{id}/splat.ply  + LODs  + processed/thumbs/splat_{id}.jpg
```

**Feature matching** is chosen by `reconstruction.matcher` in `config.yaml` —
one global setting, *not* a per-preset one. Accepted values are `sequential`,
`sequential_guided`, `exhaustive` (the default) and `exhaustive_guided`;
`_guided` adds COLMAP's `--SiftMatching.guided_matching=1`, and anything
unrecognised silently falls back to `exhaustive`. Sequential matching is O(N)
and suits a single continuous flight line; exhaustive is O(N²) and is the most
expensive stage in the pipeline on large captures.

One override runs automatically: when the session has GPS, has at least
`reconstruction.spatial_matcher_min_images` frames (default 150), and the
installed COLMAP reports `spatial_matcher` support, the pipeline uses
`spatial_matcher` instead of the configured matcher — O(N·k) rather than O(N²),
tuned for lawnmower surveys (GPS priors, ignore Z, 50 neighbours, 100 m). Most
real surveys therefore never use the `matcher` value at all; drop
`spatial_matcher_min_images` below the frame count to see it take effect, or
raise it above to force the configured matcher.

**When COLMAP stops early.** Closing the app ends COLMAP, and the run says so; if the app was killed,
its next start ends the COLMAP it left. A run on a remote worker goes on without the app. A run also
stops when less than 2 GB of disk space is left, or when one COLMAP step takes longer than
`reconstruction.colmap_step_timeout_hours` in `config.yaml` (24). What COLMAP printed is in
`<data_dir>/colmap/<run>/logs`.

Per-frame reprojection errors from COLMAP are stored and shown for each photo in
**Frames**. If torch/gsplat are not installed, the job completes gracefully
as **`colmap_only`** — you still get the sparse cloud, LAS export, and coverage
data, just no splat.

**Outputs you can download** (**View > Scene** / **Export** / API):
`splat.ply` and its `_preview`/`_medium` LODs, LAS 1.4 point cloud, optional
SuGaR mesh, a server-rendered or browser-recorded flythrough MP4, GeoJSON, and a
WebODM/OpenDroneMap georeferencing CSV-only zip.

### Pix4D and DroneDeploy control-point CSVs

The API can translate surveyed WGS84 control points for either **Pix4D** or
**DroneDeploy** without storing them in the project database:

This is not a DroneDeploy or Pix4D project/package importer. See
[DroneDeploy and Pix4D project import](VENDOR-PROJECT-IMPORT.md) for the
documented boundary, supported migration path, and requirements for a future
safe importer.

- `POST /georeferencing/control-points/import` accepts `{"format":"pix4d"|"dronedeploy","contents":"..."}`.
- `POST /georeferencing/control-points/export` accepts `{"format":"pix4d"|"dronedeploy","points":[...]}` and returns CSV text.

Both supported mappings are deliberately limited to the shared geographic
contract: no header row, one row per point as
`label,latitude,longitude,elevation_m` in WGS84/EPSG:4326. Latitude is column
2 and longitude is column 3. The importer rejects headers, empty labels,
duplicate labels, non-numeric elevations, malformed rows, and coordinates
outside WGS84 ranges. Pix4D projected-coordinate/accuracy variants are not
converted by this WGS84 endpoint; choose the coordinate system in Pix4D when
importing a projected survey file.

Example export request:

```json
{
  "format": "dronedeploy",
  "points": [{"label": "north-pad", "latitude": 41.2, "longitude": -81.5, "altitude_m": 300.25}]
}
```

The returned `contents` is `north-pad,41.20000000,-81.50000000,300.250` plus a
newline, ready to save as a `.csv` for either supported WGS84 workflow.

### GeoPackage mapped-product export

`GET /export/reconstructions/{reconstruction_id}/geopackage` downloads a QGIS-ready
GeoPackage in the configured project target CRS. Add `?comparison_id={id}` to include
the completed comparison's changed voxel cells. The exporter writes only available
layers, in this stable order: `image_locations`, `footprints`, `flight_paths`,
`coverage_gaps`, `measurements`, and `comparison_change_cells`. Invalid or unavailable
source geometry is skipped; the request remains useful for the layers that exist.

If `exports/{reconstruction_id}/dsm.tif` or `dem.tif` already exists, the package adds
the non-spatial `raster_references` table with its path. It does not create, copy, or
embed raster data, so add that TIFF separately in QGIS when needed.

### QGIS and ArcGIS Pro project files

`POST /export/reconstructions/{reconstruction_id}/gis-project-files` first refreshes
`mapped_products.gpkg`, then writes these deterministic sibling files in
`exports/{reconstruction_id}/`: `mapped_products.qgz`, `mapped_products.lyrx`, and
`mapped_products_gis_manifest.json`. The response and manifest list their fixed file
names, the GeoPackage layers that were present, and optional `dsm.tif`/`dem.tif` sidecars.
Both GIS files use relative sibling references, so move the complete directory together.
Add `?comparison_id={id}` to include the same completed comparison layer as the
GeoPackage export. QGIS gets a zipped XML project; ArcGIS Pro gets a CIM layer-document
JSON file. Neither export creates, copies, or embeds raster data.

---

### Orthomosaic tiles (WMS / WMTS-style)

After an orthomosaic export finishes, discover its layer with
`GET /tiles/{reconstruction_id}/wms?SERVICE=WMS&REQUEST=GetCapabilities`.
The layer name is `reconstruction-{reconstruction_id}`. Request a WMS PNG in Web
Mercator with `REQUEST=GetMap`, `LAYERS`, `CRS=EPSG:3857`, `BBOX=west,south,east,north`,
`WIDTH`, and `HEIGHT`; only `image/png` is supported. Slippy-map clients can instead use
`GET /tiles/{reconstruction_id}/wmts/{z}/{x}/{y}.png` (XYZ/Web Mercator, zoom 0-22).
These endpoints reproject the exported GeoTIFF on demand; they neither create imagery nor cache tiles.

## 3. The gaussian-splat trainer

The `quick` preset may inherit accelerator-specific defaults when a field is omitted from
`reconstruction.presets` in `config.yaml`. Any configured preset value remains authoritative,
even if it equals the cross-platform default. Each reconstruction status and Jobs row records
the actual accelerator, backend, iteration count, Gaussian cap, and trainer fields used.
Metal `quick` defaults to 1,250 iterations while CUDA remains at 1,000; the 350,000
Gaussian cap is unchanged. The public survey measurement and limits are documented in
[`benchmarks/metal-quick-preset.md`](benchmarks/metal-quick-preset.md).

![Data flow of the gaussian-splat trainer: COLMAP produces poses and points; our custom code seeds Gaussians and runs a training loop that calls gsplat and torch, applies a VRAM cap, and exports a splat PLY. Purple boxes are our code; orange boxes are external dependencies.](images/splat-trainer.svg)

*Purple = our custom code (the training loop, initialization, loss, VRAM cap, I/O). Orange = external dependencies it calls — the gsplat library (in-process), torch/CUDA, and the COLMAP binary (subprocess). The logic is custom; it is not dependency-free.*

The 1.0 headline feature. Earlier builds called a `gsplat.train` API that does
not exist in the real `gsplat` package, so splat training always failed silently.
1.0 replaces it with a real, in-process training loop
(`backend/services/splat_trainer.py`) built on `gsplat.rasterization`, supported
by two pure-numpy modules:

- **`colmap_io.py`** — reads the COLMAP sparse model (BIN, falling back to TXT):
  camera intrinsics, image poses (world→cam quaternions), and the sparse point
  cloud. Stdlib + numpy only.
- **`ply_io.py`** — reads/writes gaussian-splat PLY files in the exact INRIA
  3DGS layout the frontend viewer consumes, plus an opacity-based prune used for
  LOD generation.

The trainer imports torch, gsplat, and PIL **inside functions only**, so the
backend runs (and all tests pass) without the GPU stack installed.

### How training works

1. **Initialize from the sparse cloud.** Gaussian centers are the COLMAP points;
   colors come from point RGB (converted to zeroth-order spherical harmonics);
   per-gaussian scale is the log mean distance to the 3 nearest neighbors;
   opacities start at a logit of 0.1; rotations start as identity quaternions.
2. **Per-attribute Adam optimizers** (separate learning rates for means, scales,
   quaternions, opacities, and the SH bands), with the means learning rate on an
   exponential decay over the run.
3. **Each iteration** renders one random training view via
   `gsplat.rasterization` (packed mode, fp32) and computes a
   `0.8 · L1 + 0.2 · (1 − SSIM)` loss (a pure-torch 11×11 Gaussian-window SSIM —
   no extra dependency). `gsplat.DefaultStrategy` handles adaptive densification
   and pruning.
4. **VRAM safety cap.** Once the gaussian count reaches the preset's
   `max_gaussians`, densification is frozen so the run cannot exhaust GPU memory.
5. **Spherical-harmonic warmup** raises the active SH degree gradually for stable
   view-dependent color.
6. **Evaluation** every N iterations renders held sample views and records PSNR +
   SSIM; these become the lines you see under **View > Scene** when you open the run. (Metrics are on
   training views — at drone-survey frame counts a holdout split would cost
   reconstruction quality.)
7. **Export** the final gaussians to `splat.ply` in INRIA layout.

The whole run holds a process-wide GPU lock (one training job at a time, sized
for a 4 GB card) and clears the CUDA cache on exit.

### Presets

Two presets ship in `config.yaml` under `reconstruction.presets`; the trainer
derives its full hyperparameter set from the preset's iteration count.

| Parameter | `quick` (1,000 iters) | `full` (30,000 iters) |
|-----------|----------------------|-----------------------|
| Source downscale | ÷4 (≈1000×750) | ÷2 (≈2000×1500) |
| SH degree | 1 | 2 |
| Max gaussians (VRAM cap) | 350,000 | 1,000,000 |
| Densify start/stop/every | 300 / 800 / 100 | 500 / 15,000 / 100 |
| Opacity reset | disabled | every 3,000 |
| Eval every / views | 250 / 4 | 1,000 / 4 |
| SH warmup | +1 degree / 500 iters | +1 degree / 1,000 iters |

Use **quick** to validate a capture in minutes; **full** for a final,
high-quality splat. Presets only affect gsplat training — the COLMAP stages,
feature matching included, run identically under both (see §2b).

### Graceful degradation (contracts)

- **No torch/gsplat** → training raises a "COLMAP sparse cloud only" error and the
  job completes as `colmap_only`.
- **CUDA out of memory** → surfaced as a user-facing hint to switch to the quick
  preset or reduce the frame count.
- **Cancellation** is polled every iteration; a mid-training cancel marks the job
  failed ("Cancelled by user"), not a false success.
- **Thumbnail rendering** is best-effort and never raises.
- **Flythrough**: the in-browser recorder is the primary path; the server-side
  MP4 render (raw frames piped to `ffmpeg`/libx264, smoothstep keyframe easing
  that matches the browser preview exactly) needs the full GPU stack.
- **Profile and Volume** under **View > Scene** read heights from the trained splat, so they need a
  georeferenced reconstruction with a splat. Heights are metres on the photos' altitude scale
  (for DJI, above take-off), not sea level. In a merge that is the take-off of one session, the
  largest that is not a single straight pass; the run log names it and says how far the others moved.
- **"The scene may be tilted"** on a scene means that its photos spread less than 3 m to the side
  of the flight line, or that no session of a merge is wide enough to compare the take-off heights.
  GPS can be off by that much, so nothing says how far the scene leans. Measuring still works, but
  heights, volumes and positions beside the line may be wrong. Exports carry the same text as
  `placement_warning`, as the description of a GeoTIFF or a profile chart, or as a "Placement warning" record in a
  LAS file. To avoid it, fly at least two lanes 10 m apart.
  - A height is the median of up to 16 solid Gaussians within 1 m that agree on a layer and
    surround the point. The highest such layer is used, so a roof hides the floor under it.
    Anywhere else the height is unknown: it is never estimated or set to 0.
  - A profile shows unknown stretches as gaps. A volume states the share of the area it covers, and
    is refused when less than 80% of the area or of its outline has surface data.
  - Volume is cut and fill against a level base at the mean surface height along the outline. Draw
    the outline on the ground around the object. On sloping ground the slope itself counts as cut
    on the high side and fill on the low side.
  - Clicks for every measuring tool and for annotations land where the line of sight first meets the
    reconstruction: slopes, box tops, walls, and the ground under a tree or bridge seen from the
    side. They use the same solid Gaussians as the heights, so floaters are passed over. An
    annotation is stored at the height of that point.
  - Within about 10 cm of an edge a click can land on what is behind the object, which can be metres
    away. The viewer shows the height of each placed point: check it there.
  - Over a hole or beside the site no point is placed and the viewer says why. Clicks made after a
    failed one are dropped with it, so an outline never misses a corner.
  - **Distance** gives two lengths: horizontal, and slope (the straight line between the two points,
    height included). **Area** is horizontal, as on a map, even when the corners differ in height.
  - Without surface heights, Distance and Area place points on a flat plane instead (height 0 m, or
    scene Y = 0 without a geo-transform) and the panel for the tool warns that the numbers can be wrong.
    Without a geo-transform the units are scene units and Annotate is off.
  - This has been checked on synthetic splats of known shape, not against a surveyed site. Check a
    known object before relying on a number.
  - API: `POST /reconstruction/{id}/surface-heights` with `{"points": [[x, y, z], ...]}` in scene
    coordinates (at most 20,000) returns `heights_m` in the same order, with `null` where unknown,
    and `median_height_m`. `POST /reconstruction/{id}/surface-point` with `origin` and `direction`
    returns the `point` where that line first meets the surface, or `null`. Reconstructions without
    a geo-transform get `422`.
- **Presentation mode**: under **View > Scene**, **Present** flies through the views added under
  **Flythrough** without any panels or the map beside it, with a pause and 0.5x, 1x, 1.5x and 2x speed.
  With fewer than two views it opens that panel first. Notes appear as captions when the camera passes near
  them. Keyboard: `Space` pauses and goes on, `←` and `→` go to the previous and next view, `Esc` leaves.

### Validated performance (RTX 3050 Ti, 4 GB)

End-to-end runs on an 86-frame, 4K house orbit:

| Preset | Wall time | Gaussians | PSNR | SSIM | Peak VRAM |
|--------|-----------|-----------|------|------|-----------|
| quick  | ~6 min | 85,635 | 23.19 dB | 0.589 | 3.9 GB |
| full   | ~70 min | 1,015,964 (cap fired) | 27.45 dB | 0.794 | 3.9 GB |

Peak VRAM in both runs is COLMAP's GPU feature extraction; training itself held
≈2.3 GB. The full preset hit and held the 1,000,000-gaussian cap with no OOM.

> **Windows GPU note:** because torch's extension loader re-runs a `where cl`
> compiler check on every load, the backend itself must be launched from a Visual
> Studio `vcvars64` environment (with `cl.exe` on PATH), even when gsplat's
> kernels are already compiled and cached. See [SETUP.md](SETUP.md).

---

## 4. Quick start

### Geotag from the CLI

```bash
# 1. Extract frames from the video
ffmpeg -i flight.mp4 -vf fps=8:round=up extracted/frame_%05d.jpg

# 2. Geotag them (takeoff altitude is meters above sea level)
drone-video-geotagger --video flight.mp4 --frames extracted --takeoff-altitude 236.94
```

Output lands in `extracted_geotagged/`. Add `--in-place` to update the original frame folder instead. Full flag list: `drone-video-geotagger --help`.


### Browser upload import

Click **Import** in the top bar and choose or drop the folder with the JPEG photos of one flight. The window shows what it found before anything is sent; **Upload and import** then sends the files to the backend in pieces and imports them. Use **Folder on the server** only when the photos already lie under `imports/` on the machine that runs the backend.

### Run the web app

```bash
# Backend (from the repo root)
python -m backend                           # one API process; API at http://localhost:8000, docs at /docs

# Frontend
cd frontend && npm install && VITE_API_URL=http://localhost:8000 npm run dev   # http://localhost:5173
```

Then: drop a geotagged frame folder under `imports/`, import it from the app,
mark usable frames under **Frames**, and start a reconstruction from **Reconstruct**
(start with the `quick` preset). Watch progress in **Activity**, then open the result
under **View > Scene**.

External binaries: `ffmpeg` and `exiftool` are required for the CLI; `colmap`
plus a CUDA GPU with torch + gsplat are required for reconstruction (all optional
and detected at runtime). See [INSTALL.md](INSTALL.md) and [SETUP.md](SETUP.md).


## 5. Sharing a reconstruction

**Export**, **Share link** creates a revocable, opaque link to the run chosen at the top of that screen. A link
works for seven days and can have a password. Its address is shown only once, so copy it then.

The page behind it fills the window with the scene, opened as a preview first, like **View**. **About this scene**
has its numbers, and **Download** its files: the scene (PLY), the point cloud (LAS) and the mesh (GLB, OBJ), as far
as there are any. The **title** you give a link stands at the top with the day of the flight; without a title
the page shows neither, nor the name of the session. Behind a password nothing is told before it is entered.

The bearer token is returned once, in the creation response, and lives only in the viewer URL — it
is never stored in plaintext and never appended to artifact URLs. Password unlock issues an
`HttpOnly`, `SameSite=Lax` session cookie scoped to `/share` (marked `Secure` over HTTPS or behind a
TLS proxy). A cookie unlocked for one link cannot be replayed against another reconstruction.

Public responses distinguish the failure modes:

| Status | Meaning |
|---|---|
| `401` | The link is password-protected and not yet unlocked; the body carries `"code": "share_password_required"` next to `detail` |
| `403` | Wrong password, or the token does not match this reconstruction |
| `410` | Expired or revoked |

The viewer shows its password form on that `code`, not on the message text.

The links that still work are listed below the form, with their title, their run, the day they end and
whether they have a password, each with a **Revoke** button. Over the API, owners can create, inspect and
revoke links:

```bash
POST /export/reconstructions/{id}/share-link         # optional: title, password, expires_in_s
GET  /export/reconstructions/{id}/share-links
POST /export/reconstructions/{id}/share-links/{share_link_id}/revoke
```

Links signed before 2.0.0 keep working until their signed expiry, but the legacy query-token
artifact format is no longer issued for new links.

## 6. Backups

`POST /storage/backup` takes an additive, versioned snapshot of the live SQLite database, a
sanitized `config.yaml`, and whichever of `imports`, `processed`, and `exports` you select. Every
copied file is SHA-256 recorded in `manifest.json`. The database is copied through SQLite's backup
API, so the WAL and SHM sidecars are deliberately not included.

Startup takes its own copy as well. When the app starts against an existing database that is
behind the migration head, it copies the database — through the same SQLite backup API — into a
`pre-migration/` directory beside the database file, and only then runs the migration. A fresh
database and one already at head are skipped, so an up-to-date install pays nothing. The copy is
logged at INFO with its path and how long it took, and `backup.pre_migration_keep` (default 3)
bounds how many are retained; the oldest is deleted first. If the copy cannot be written — a full
disk, an unwritable directory — startup fails and the migration does not run, because that copy is
the only rollback point.

Destinations must be allowlisted in `config.yaml` first — a local path has to match an entry
exactly:

```yaml
backup:
  local_destinations:
    - "E:/telemetry-backups"
  rclone_remote: "archive:telemetry-backups"   # credentials stay in the rclone config
  rclone_timeout_seconds: 3600                  # optional; a longer copy is killed and reported failed
```

Then submit `{"destination": "local", "local_destination": "E:/telemetry-backups"}` or
`{"destination": "rclone"}`, optionally with an `artifacts` list (default
`["processed", "exports"]`). Remote backups shell out to `rclone copy` — never `sync`, and never a
deletion flag — and rclone credentials and command output are never written into the snapshot or
returned by the API.

For a scheduled backup, define a named target drawn from the same allowlist and select it by name.
`daily_at` uses the server's local clock:

```yaml
backup:
  local_destinations:
    - "E:/telemetry-backups"
  targets:
    nightly_local:
      destination: local
      local_destination: "E:/telemetry-backups"
      artifacts: ["processed", "exports"]
  schedule:
    enabled: true
    target: nightly_local
    daily_at: "02:00"
```

Only one backup runs at a time, so a slow remote copy is never overlapped by the next scheduled
run. `GET /storage/backup-schedule` reports operational status only — last run, next run, result —
never target credentials or command output. The scheduler is off unless `enabled: true`.

### Restoring a snapshot

A snapshot is a plain directory, so recovery is one verification plus three copies. There is no
restore endpoint and no restore button: restoring is a deliberate act performed against a stopped
backend, because the backend migrates the database on startup.

1. **Verify the snapshot before touching the install.** Every recorded file is re-hashed against
   `manifest.json`; a file that is missing, resized, re-hashed differently, or not recorded at all
   rejects the whole snapshot:

   ```bash
   python -m backend.services.artifact_backup "E:/telemetry-backups/artifact-backup-v1-..."
   verified 4 files in artifact-backup-v1-20260902T031500Z-9c1f0ab3
   ```

   A non-zero exit means that copy is damaged — reach for an older snapshot rather than restoring
   it. (`verify_backup()` in `backend/services/artifact_backup.py` is the same check in-process; it
   raises `BackupError` and returns the manifest on success.)

2. **Stop the backend, then restore the database.** Delete the sidecars first: a `-wal`/`-shm` pair
   belongs to the database file that created it, and removing them is what guarantees the restored
   file is read exactly as the snapshot left it. `data/` here is the folder the running
   database is in: normally `data_dir`, or the app's own `data/` if the log says an existing database
   there is in use.

   ```bash
   rm -f data/drone_mapping.db-wal data/drone_mapping.db-shm
   cp "<snapshot>/database/drone_mapping.db" data/drone_mapping.db
   ```

3. **Restore the artifacts you backed up.** A snapshot holds only the directories that backup
   selected, and copying them back is additive — files created after the snapshot are left alone:

   ```bash
   cp -R "<snapshot>/artifacts/processed/." processed/
   cp -R "<snapshot>/artifacts/exports/." exports/
   ```

4. **Restore `config.yaml` and put the secrets back** — see the next section; the snapshot's copy is
   sanitized and is not a drop-in replacement.

5. **Start the backend.** `init_db()` runs `alembic upgrade head` against the restored database, so
   a snapshot taken on an older release migrates forward on this first start. Confirm with
   `GET /health`, then open one session and one reconstruction to confirm the artifacts resolve.

To undo a bad Alembic upgrade, restore the database from the snapshot taken before it and pin the
old release: Alembic migrations here are forward-only, so re-running the new build against the
restored file simply upgrades it again.

### Restoring the secrets a backup deliberately drops

Backups sanitize `config.yaml` on the way out, replacing **the whole value** under any key matching
`password`, `secret`, `token`, `credential`, or `api_key` with the string `***REDACTED***`. For the
shipped configuration that is exactly three places:

| Key in the snapshot's `config.yaml` | What was lost | Put back by hand |
|---|---|---|
| `api_key` (the entire block) | `enabled`, `key_hash_env` | the block, as a mapping |
| `remote_worker.auth_token_env` | the env var's *name* | `REMOTE_WORKER_TOKEN` |
| `cesium_ion.token_env` | the env var's *name* | `CESIUM_ION_TOKEN` |

Copying the sanitized file over a working `config.yaml` without repairing it fails at startup with
`api_key must be a mapping`, because `api_key` is now a string. Restore your own copy of
`config.yaml` and treat the snapshot's as a reference for the non-secret settings.

The secret *values* have never been in any backup — they live in environment variables and in
rclone's own configuration, and none of them survive a rebuild of the host. Set the ones your
deployment uses before the corresponding feature will work again: `DRONE_MAPPING_PIN_HASH`,
`DRONE_MAPPING_API_KEY_HASH` (both scrypt hashes, not the PIN or key itself), `REMOTE_WORKER_TOKEN`,
`WEBODM_JWT`, `CESIUM_ION_TOKEN`, `DJI_API_KEY`, plus the remote's credentials in the rclone config
if you back up to rclone. Share links survive a database restore — their tokens are hashed with no
host-specific secret, so an existing link keeps working until its recorded expiry.

## 7. Importing

**Import** opens a window. Choose or drop the folder with the JPEG photos of one flight: the window shows how many
it found, their size and the first few, and takes the session's name from the folder. **Upload and import** sends
them to the backend in pieces and runs the same import pipeline as any other source. At the end it says how many
photos are good and why the others are not, and **Open this session** goes to them. You can close the
window while the photos are read; a message tells you when that is done.

**Folder on the server** is for photos that already lie under `imports/`. A finished upload is kept under
`imports/browser_imports/<upload id>/`, the folder its session imports from; an upload left
unfinished for `browser_uploads.cleanup_after_hours` (24 h by default) is removed from staging.

**Choose a folder** also takes files that a desktop client has already synced from OneDrive, Google
Drive, Dropbox, or similar. The provider's own client and the operating system authorize access;
the browser only submits the files you explicitly select, through the same chunked upload. There is
deliberately no "import from URL" endpoint, and the backend never stores cloud-provider OAuth
tokens — a direct provider integration would need a registered OAuth client and redirect URI,
least-privilege scopes, an encrypted token lifecycle, and a redirect/DNS policy before it could be
added safely.

### Tesla Dashcam clips

The app can check the recordings of a Tesla, show which cameras can be used, and build a 3D scene
from up to 30 seconds of a drive. It only reads the recordings and never changes them.

1. **Allow a folder.** Add the folder that holds your recordings to `config.yaml`. Nothing is
   allowed until you do.

   ```yaml
   tesla:
     media_roots:
       - /path/to/your/recordings
   ```

2. **Choose.** Open the app as `localhost` on the computer that runs it. In **Import** pick
   **Tesla Dashcam**, and write the folder (your `TeslaCam` folder, or one below it) and a session name.
   To take single files, open **Choose single files instead** and paste their locations, one per
   line.
3. **Inspect.** The first inspection starts by itself and the session opens on **Clips**. You can
   cancel it there, or inspect again later. It needs `ffprobe`.
4. **Look.** **Clips** shows every camera of the drive at one moment and, below, the drive from start to
   end as a strip of pictures. The line at the top says how many minutes have every camera. **Files of
   each minute** has one row per minute and one column per camera. A cell says **Usable**, **Missing**,
   **Not recorded** (a camera this car does not have), or what is wrong; open it to read why. Files
   that could not be placed are listed below it as set aside.

If the drive with the recordings is not connected, the last result stays readable, without pictures.
Connect it and return to the window.

**Choose a window.** With several drives in the folder, choose one at the top. Each says how long it is
and whether it is measured or has a saved window.

1. **Look around.** Click the strip, or move **Moment shown**, to see the cameras at another time. Before
   measuring, each camera counts from the start of its own file, so they can be up to seconds apart.
2. **Measure timing** works out how the cameras of that drive line up. It starts only when you ask,
   took about 5 seconds per recorded minute on one Mac, and can be cancelled. It needs the
   recordings to be connected. After that every camera says **Lined up**, **Not lined up** or **No file**
   for the moment shown. **Timing of each camera** has the details: how far each starts from the front
   camera, lost frames, and whether telemetry and a position were found (never the position itself).
   Parked minutes carry no telemetry and often cannot be lined up; that is normal.
3. **Part to use.** The first 30 seconds are suggested, the most a 3D scene uses. Route can show a part
   of up to 5 minutes. Drag the two yellow edges, or type the start and end as minutes:seconds; the
   cameras show the edge you move. By keyboard an arrow moves an edge by a second, with Shift by a tenth.
   Then press **Save window**. The app says **Ready for a 3D scene**, or why it is not, such as cameras
   the car does not have. A window can be saved while the recordings are not connected.

**Build a scene.** **Reconstruct** shows the part of the drive you saved and whether a scene can be built from
it. With several drives, choose one first. When a scene cannot be built, **Build scene** is off and the reason stands
beside it: scenes need a Mac with Apple silicon and a window of at most 30 seconds.

- One build runs at a time, and the recordings have to be connected. On one Mac with an M5 chip, 22
  seconds of driving took 15 to 20 minutes. Keep the app running until it is done; if it stops, start
  the build again.
- The step and the percentage are shown at the top of the screen and in **Activity**. **Cancel build** stops
  it and keeps nothing of it.
- **Open scene** shows the result under **View**, **Scene**. It opens where the front camera was; the
  slider **Along the drive** moves along it, **From above** shows the whole stretch with the car's path, and
  **From the car** goes back. Drag, scroll or use the arrow keys to look around. The scene looks best from the road the car drove on,
  gets blurry away from it, and shows moving traffic as smears unless it is taken out as below.
- **Build again** makes another scene and keeps the earlier ones; choose between them at the bottom left.
  A 22-second scene takes about 170 MB.
- The bin beside that choice deletes the scene on show and its files after asking. It cannot be
  undone, and your recordings are not touched. A scene still being built is cancelled in
  **Activity** instead. Deleting the session deletes all its scenes.
- A Tesla scene has no proven scale or location, so it cannot be measured, placed on the map or
  exported.

**Take moving cars out of scenes.** This is off until you add a car detector, YOLOX-s from OpenCV's
model zoo. The app never downloads it.

1. Download `object_detection_yolox_2022nov.onnx` (36 MB, listed as Apache 2.0) from
   [OpenCV's page](https://huggingface.co/opencv/object_detection_yolox).
2. Put it, under that name, in a folder named `models` inside the app's data folder, `data_dir` in
   `config.yaml`. The app checks that it is exactly this file and otherwise builds scenes as before.
3. Under **Reconstruct**, **Options**, leave **Take out moving cars** ticked and build a scene. For 22 seconds of
   driving it added about 2 minutes on a Mac with an M5 chip. Untick it to keep the cars, for example
   when a parked one went missing. Without the right file the box is off and says why.

The detector runs on this computer. Each vehicle's place on the road is worked out from the car's
path; one seen to travel about 15 m or more along the road counts as moving and is replaced by what the
street looks like without it. Parked cars stay. So do people, cars that cross your road or move off
slowly, and all traffic when moving cars are in more than half of the pictures. At the bottom left
an open scene says how many pictures moving cars were taken out of. It says they were not looked for when the
box was off, and for scenes built before this was added.

**Play the route back.** Under **View**, **Route** draws where the car went in a saved window: north
up, to scale, on a blank background with no map. **Play** runs at real speed, or move the slider to
any time to read the speed, heading and gear there. Where nothing was recorded the line is broken and
the marker disappears. **Follow car** draws the route closer and keeps the car in the middle as
the time moves; while there is no position it stays where the car last had one. Press it again for
the whole route. The card on the drawing has one camera's picture at the same time; **Camera** chooses
which. Where there is little room, the choice of the drive and **Follow car** are behind **Drive**. While playing it changes about twice a second at most, so it
is a way to look around a moment and not smooth video. A camera with a gap, no file or no line-up with
the others shows no picture and says why. Pictures are read from the recording when asked for and are
not saved. This needs ffmpeg. The route is read from the recordings each time it is opened, so they have to
be connected, and no position is stored or sent anywhere else. Anyone who can open the app can see it, as with photo positions; share links cannot.

### SD-card and watch-folder auto-import

Set `auto_import.enabled` and list each mounted card or staging folder explicitly, then restart the
backend:

```yaml
auto_import:
  enabled: true
  roots:
    - "E:/DCIM"
  poll_interval_seconds: 10
  stable_seconds: 30
```

The watcher polls, waits for a media directory to sit unchanged for `stable_seconds`, and then
starts the normal image-import pipeline. It never discovers drives on its own and never imports
outside `roots`. `GET /auto-import/status` reports which roots are watched, missing, or
unsupported.

It imports directories containing the configured image extensions (JPEG by default). It does not
copy card contents, watch video-only folders, or revisit a folder once its media-manifest
fingerprint has been claimed — that fingerprint is persisted, so a completed import is not repeated
after a restart. Move or copy edited media into a new folder when you want it imported again.

## 8. API-only workflows

These endpoints have no button in the UI. They exist for scripting and for the batch pipeline, and
they are live in `/docs` alongside everything else.

**Reproducibility manifest** — records exactly how an artifact was produced, for audit trails.

```bash
curl -X POST "http://127.0.0.1:8000/export/reproducibility-manifest?workflow=reconstruction"
```

`workflow` is the stage to describe; add `artifact_path` to pin the manifest to one output file.

**WebODM package** — a complete OpenDroneMap job: the images plus an options manifest, rather than
the CSV-only georeferencing zip **Export** produces.

```bash
curl -X POST "http://127.0.0.1:8000/export/webodm-package?session_id=1&mode=exif&include_images=true"
```

Set `mode=gcp` with `include_gcp=true` to drive it from ground control points instead of EXIF.

**Reconstruction bundle** — the completed mesh GLB and its sidecars as a single download. Returns
`202` while the reconstruction or its mesh export is still running, `404` if no GLB was produced.

```bash
curl -O -J "http://127.0.0.1:8000/reconstruction/1/download-bundle"
```

**Surface model (DSM)** — the heights of a scene as a GeoTIFF in `exports/{id}/dsm.tif`. It is made from the
point cloud, so download that once before: **LAS** under **Export**, or **Download LAS** under **View > Scene**.
**Slope** on the map is worked out from it.

```bash
curl -X POST "http://127.0.0.1:8000/export/reconstructions/1/elevation?product=dsm&resolution_m=1"
```

`resolution_m` is the size of a cell. When it is finer than the points are dense, most cells stay empty and
there is no slope to show.

**Checkpoint validation** — scores a finished reconstruction against independently surveyed points,
which is the honest way to measure accuracy (points used for registration cannot also validate it).
Coordinates are **UTM easting/northing in metres** in the reconstruction's zone (the `utm_zone` of
`GET /reconstruction/{id}/geo-transform`), with `z` in the same height frame as the LAS export; at
least one is required. The mesh or splat is mapped into that frame through the solved
geo-transform, so the reconstruction must be georeferenced (otherwise `422`). The response's
`frame` names the CRS the distances were measured in.

```bash
curl -X POST http://127.0.0.1:8000/reconstruction/1/validate-checkpoints \
  -H "Content-Type: application/json" \
  -d '{"points": [{"label": "CP1", "x": 591265.40, "y": 3873518.85, "z": 12.87}]}'
```

**GCP list** — converts marked ground control points into a list for downstream tools. Each point
ties a pixel in a named image to a world coordinate, so `image_filename`, `pixel_x`, `pixel_y`,
`longitude` and `latitude` are all required; `altitude_m` and `label` are optional.

```bash
curl -X POST http://127.0.0.1:8000/georeferencing/gcp-list \
  -H "Content-Type: application/json" \
  -d '[{"image_filename": "frame_00042.jpg", "pixel_x": 2011, "pixel_y": 1488,
        "longitude": -81.5, "latitude": 41.1, "altitude_m": 297.4, "label": "GCP1"}]'
```

**Duplicate import check** — advisory only. Flags a folder that looks like an already-imported
session; it never blocks the import, so it is useful as a pre-flight step in a script.

```bash
curl -X POST http://127.0.0.1:8000/uploads/imports/check-duplicate \
  -H "Content-Type: application/json" \
  -d '{"folder_path": "incoming/flight-07"}'
```

## Semantic labels

For completed splat reconstructions, the Semantic Labels workflow can attach a
sidecar `semantic_labels.npz` without changing `splat.ply`. The workflow maps
each gaussian to one of six operator classes: ground, vegetation, structure,
vehicle, water, or other. The viewer can use the sidecar as a class overlay, and
LAS exports use it to populate ASPRS classification codes when present.

The first run downloads the default model, NVIDIA's SegFormer. NVIDIA's
[licence](https://github.com/NVlabs/SegFormer/blob/master/LICENSE) allows it for research or
evaluation only, not for commercial work.

Quality expectations are intentionally conservative. The default SegFormer/ADE20K
model is small enough for field hardware, but ADE20K is not an aerial-survey
dataset. Expect good separation for broad ground/vegetation/structure regions and
more mistakes on oblique imagery, tiny vehicles, reflective water, shadows, or
classes absent from ADE20K. Treat the output as an operator QA aid, not a surveyed
truth layer. If more than about 30% of points are unlabeled on a normal survey,
recheck frame coverage, COLMAP registration, and GPU dependency status before
trusting downstream LAS classifications.

## ML-assisted defect detection: investigation verdict

No automatic defect-detection workflow is currently available. The Semantic
Labels workflow is **not** a crack, corrosion, water-damage, or missing-material
classifier: its SegFormer-B0 model is trained for ADE20K scene parsing and its
output is deliberately collapsed to the six broad classes above. In particular,
the `structure` label means a scene region is structural; it is not evidence that
the region is defect-free or defective. The model card identifies this checkpoint
as ADE20K `scene_parse_150`, not an aerial-inspection or defect dataset
([model card](https://huggingface.co/nvidia/segformer-b0-finetuned-ade-512-512)).

Use **Frames** to flag a defect, select one or more supporting
photos, and record category, severity, and notes. Semantic Labels can be used as
an optional scene-context overlay while reviewing, but never to create defect
records automatically or to prioritize a safety decision without operator review.

Before an automatic workflow can ship, a candidate must use a defect-labelled,
representative aerial-inspection dataset and produce a localized candidate plus
confidence for each supported defect class. It is accepted only after an
independent held-out survey validates the agreed per-class precision/recall and
false-negative limits at the intended operating threshold, with every candidate
remaining reviewable in the existing manual workflow. Reject a candidate that
only produces broad scene classes, lacks held-out validation, cannot localize the
defect to source imagery, or cannot expose a threshold/confidence for review.

The next experiment is to collect or license representative, image-level and
defect-localized crack/corrosion examples for one narrowly defined asset type;
write the class definitions and pass/fail metrics before training; then compare a
defect-specific baseline against a held-out flight before proposing any API or UI
automation. This keeps the current manual evidence trail useful whether the
experiment succeeds or is rejected.
