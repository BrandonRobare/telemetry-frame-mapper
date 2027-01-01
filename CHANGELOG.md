# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## Unreleased

### Changed

- The app has a new look: grey around your pictures, one yellow for what is selected, larger text and
  one kind of button. Every state also has a word, so none is told by colour alone. New installs start
  dark; **Settings**, **General**, **Theme** also offers light and as the computer is set.
- Sessions and runs are shown by their pictures. **Projects** is a page of large ones, each with its
  session's state. **Overview** shows the 3D scene, or a photo until there is one, and says what every
  step came to. **Activity** lists each run with its picture and its session's name, and the log
  shows each defect as its photo. On a phone, **Menu** lists the project's sessions the same way.
- Every new scene gets a large picture, on a Mac and for dashcam drives too, taken from where one of
  its photos was. Scenes made earlier are shown by a photo of their session. The small copies of photos
  are 480 px wide now, and the three settings for their size and quality are gone.
- **Frames** fills the window with the photos. Beside them is the selected one, large, with its quality,
  place, defects and whether a run uses it; on a phone it is a page of its own. Several photos are
  selected as in other programs, also by keyboard. **GPS Sync** follows the same look.
- **Clips** shows every camera of a drive at one moment, also before measuring, and the whole drive as a
  strip of pictures: drag its two edges to choose the part for the scene, and the cameras show where you
  are. In the API, `GET /sessions/{id}/tesla/drives/{digest}/picture` takes `clock=drive`.
- **View** fills the window with the scene or the map, and everything else lies on it; on a phone the
  tools, the run and the notes are three buttons. The scene says how much of it is loaded, and **Load all**
  loads the rest into the same view, with the camera and the measurements as they were
  ([#1250](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1250)). While you measure, the value so far
  stands beside **Undo point**, **Finish** and **Cancel**, and **Flythrough** is a panel you open
  ([#1258](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1258)).
- On the map every photo is a dot, and a card shows the chosen one; its arrows lead to every photo, so
  none needs a mouse. A press on the map no longer jumps to the scene, and the map's downloads are under
  **Export** only. In the API, `GET /images` says with `altitude_is_msl` when a height is above sea level.
- **Projects** has one search for names, notes, tags, logs and defects, and one window to tag, move,
  save or delete a session, or several at once.
- **Reconstruct** starts with what is going on: the new run, or the one at work or the one that failed, with
  its steps, its time and its log. Beside it is what the finished runs made. A drive has the same screen
  ([#1257](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1257)).
- **Import** shows the photos it found before anything is sent, can be closed while it works, and ends with
  how many are good and **Open this session** ([#1255](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1255)). The first
  start says what will happen and whether the programs it needs are there.
- **Export** is one list with the 3D scene first, and a format that cannot be made says why. The survey
  report is black on white, starts with a picture of the scene and still loads nothing from elsewhere.
- A shared page fills the window with the scene, and **Download** has its files. A link can have a title,
  which is shown with the day of the flight; without one the page tells neither. A link that does not work
  says why. In the API, `POST /export/reconstructions/{id}/share-link` takes a `title`, and
  `GET /share/{id}/picture` has the picture ([#1259](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1259)).
- **Settings** has plain names and one **Save** for all its sections, and **Undo changes** takes back what is not
  saved. Settings that nothing reads yet stand under **Not used yet**. **Storage** says before a clean-up which
  files are deleted and which are moved.
- **Plan**, **Compare**, the checklist and `/mobile` follow the new look. Runs are called "Run 4, quick"
  everywhere.
- The check before a run says "Problem found", "Check this" or "No problem found", with the reason first.
  The score out of 100, the photo-match check and the advice to drop frames from well-flown surveys are
  gone. In the API, `score` and the `match_density` fields are no longer returned by the quick report,
  the preflight report and the survey report
  ([#1212](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1212)).
- **Compare** always warns that each date was placed by its own GPS, says "possible change", and shows
  both capture dates; the GeoJSON export carries the same. It no longer compares sparse points with
  splat centres, and refuses two runs that share neither. Saved comparisons can be opened again
  ([#1211](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1211)).

### Fixed

- **Fly the gaps again** on **Plan** no longer asks for a number that no screen showed. It takes the newest
  coverage check of the session chosen at the top and says how much was covered. Without a check, or
  without gaps, it says so and leads to the map. The map on **Plan** moves to the new plan, and no longer
  hides the messages.
- A drive whose car records four cameras no longer says that its cameras can be lined up for a 3D scene.
  **Clips** names the missing cameras, and the button at the top right no longer offers to build a scene from it
  ([#1254](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1254)).
- A session's scene is found however many newer runs other sessions have. The bar, **Overview**, **View**
  and **Export** looked only through the 50 newest runs of all sessions. In the API, `GET /jobs/` takes
  a `session_id`.
- **Compare** and `/mobile` find a session's runs however many newer ones there are, and a comparison of two
  large scenes opens; more than about 120,000 changed places ended in "This screen failed to render".
- **Map picture**, the first screen and the match tolerance for flight logs, all in **Settings**, now have an effect.
- One browser can have several shared pages with passwords open. Unlocking the second used to lock the first.
- Potree files can be made without downloading the point cloud first.
- An import shows its progress on **Overview**, in the bar and on **Projects**, where they said
  "No photos", and the photos appear by themselves when it ends.
- The message at the end of a run names the session, not only the number of the run.
- The line around the control the keyboard is on now also shows on tabs, on the map and on a selected
  photo. On a phone, the photo list beside the map scrolls to its end. The form for an annotation stays
  inside the scene; opened near the edge, it used to push the picture out of its frame.
- **Reconstruct** says above Start what a run will give: a 3D scene, camera positions only, or that it
  cannot start because COLMAP is missing, with the install command. It warns when there is too little
  memory for the pictures. After a failure, the error, the log and **Start again** are at the top of the screen.
  With a remote worker, missing tools on this computer no longer count
  ([#1214](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1214)).
- A run's time now starts when work on it begins, not when it is queued, and five hours read as "5h 0m".
  The invented time left is gone. The page title shows the progress, and a tab in the background says
  when the run has ended ([#1213](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1213)).
- A scene flown in one straight pass is now marked as possibly tilted. If the photos spread less than
  3 m to the side, GPS noise decides how far the scene leans. The run log and the Scene page say so,
  and measurement files, GeoPackages, GeoTIFFs, point clouds, share bundles and 3D Tiles carry the
  warning. If a scene cannot be placed on the map, the run log names the cause, such as photos without
  heights ([#1207](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1207)).
- Merging flights that took off at different heights no longer tilts the scene. The heights of each
  session are first moved to the take-off level of one of them, and the run log says by how much. It
  warns when no session is wide enough to compare them. A run of one session is placed as before
  ([#1207](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1207)).
- Closing the app during a drone run also ends COLMAP, and the run says that the app closed. If the app
  is killed, its next start ends the COLMAP it left running. A run on a remote worker goes on. A drone
  run stops with a clear message when less than 2 GB of disk space is left, each COLMAP step keeps a
  log in the run's `logs` folder, and `reconstruction.colmap_step_timeout_hours` (24) limits how long
  one step may take ([#1209](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1209)).
- **Reconstruct** says before Start how many photos COLMAP will leave out because they have another
  size, and after a run how many were placed in each session, where the longest gap is and which
  photos are missing. A merge that placed no photo from one of its sessions says "Partly complete".
  If the run's COLMAP folder is gone, the screen says so. In the API, the registered counts of the
  diagnostics and the quality scorecard are `null` when they are not known, not 0
  ([#1208](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1208)).
- A photo whose only height is above sea level no longer gets a footprint as if that were its flying
  height, so coverage is not overstated. The map draws it as a point, and the check before a run and
  the run log both warn when a run mixes the two kinds of height. Import older sessions again to correct them
  ([#1210](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1210)).
- **Frames**: every button says how many photos it changes, such as **Skip 26 photos**, and
  **Undo** gives every photo its earlier mark back. In the API, `PATCH /images/bulk` now
  clears a mark that is sent as `null`; a mark that is left out stays as it is
  ([#1237](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1237)).
- The photo report in **Overview** and in the import window shows the final numbers when an import
  ends, without a reload ([#1243](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1243)).
- **GPS Sync** checks "No GPS" photos again once they have a position, so good ones can be used in a
  run. Marks made by hand stay as they are. In the API, `POST /flight-logs/apply` also returns
  `newly_usable` ([#1244](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1244)).
- A run without a splat trainer says that it has no 3D scene, and **Scene** opens an older run that
  has one. A missing scene file shows an error instead of loading without end
  ([#1246](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1246)).

## [4.0.0] — 2026-12-29

### Upgrade actions

- Geotag frames again if an older DJI subtitle supplied their height, and upload and sync DJI `.txt`
  flight logs again. Existing results do not change by themselves. See **Fixed** below.
- Behind a proxy that uses another name over plain HTTP, add the address you type to
  `deployment.cors_origins`. Otherwise changes made in the browser are refused.

### Security

- Another website can no longer make your browser act on the app, such as resetting settings,
  archiving a session or cancelling a job. Such requests are refused with `403`. Behind a proxy
  that uses another name over plain HTTP, add that address to `deployment.cors_origins`
  ([#1176](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1176)).

### Added

- Tesla scenes can be built without the ghosts of cars that drove past. It needs a car detector that
  you add yourself, as the user manual explains; nothing is downloaded. **Take out
  moving cars** next to **Build scene** turns it off for one build, and an open scene says how many
  pictures cars were taken out of
  ([#1065](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1065)).
- **Follow car** under **View**, **Route** draws the route closer and keeps the car in the middle as
  the playhead moves; press it again for the whole route
  ([#1063](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1063)).
- **Delete scene** under **View**, **Scene** removes one finished Tesla scene and its files. The
  recordings and the other scenes stay
  ([#1061](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1061)).
- On a Mac with Apple silicon, build a 3D scene from up to 30 seconds of a Tesla drive: **Build scene**
  under **Reconstruct** runs it with its progress and can be cancelled, **Activity** lists the builds,
  and **View**, **Scene** opens the result from the car's front camera and follows the drive. A build
  stops when less than 2 GB of disk is free, and stopping the app ends it and removes its pictures
  ([#1059](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1059),
  [#1060](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1060),
  [#1061](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1061)).
- The backend can solve where a Tesla's cameras were from the pictures alone, without GPS, and
  refuses a result it cannot believe. Building a scene uses it
  ([#1064](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1064)).
- Under **View**, a Tesla session has **Route**: the saved window's route drawn on this computer
  without any map, with a playhead that shows speed, heading and gear, and one camera's picture at
  that time, read from the recording and not kept. Nothing about the position
  is stored ([#1063](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1063)).
- Under **Clips**, measure how the cameras of a Tesla drive line up and save a time window of it.
  The first 30 seconds are suggested, the most a 3D scene uses.
  **Reconstruct** shows whether the window can be used
  ([#1055](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1055)).
- Choose **Tesla Dashcam** in the Import dialog, pick a folder or files, and read under **Clips**
  which cameras recorded each minute and whether the clips can be used
  ([#1055](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1055)).
- The backend can make a **Tesla Dashcam** session from local recordings and inspect them without
  changing them; everything else refuses such a session
  ([#1052](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1052)).
- Distances and areas measured in a scene can be saved with a name, shown again, deleted and
  exported as CSV or GeoJSON ([#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136)).
- The 3D canvas works from the keyboard: orbit, pan, zoom, first view, and placing, finishing and
  leaving a tool. The map has a list of footprints by file name ([#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136)).
- While a run on this computer is training, a scene shows its still image with **Open the scene
  anyway** instead of loading onto the busy GPU ([#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136)).

- Click a thumbnail in **Frames** to see the photo large, with its flag, scores and controls, and
  step through the photos with the arrow keys. A line above the grid says how many photos a run
  will use, and the large view says whether this one is among them ([#1134](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1134)).

- **Projects** lists a project's sessions, with search, tags and bulk edits. The app remembers the
  selected project and session after a reload and puts them in the address ([#1133](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1133), [#1156](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1156)).

- A failed or cancelled run in **Activity** opens to its full error, session and saved log. **Start
  again** repeats it with the same photos and preset and your current Settings, or says why it
  can't. Logs now survive a restart ([#1137](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1137), [#1157](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1157)).

### Changed

- Splat cleanup and compression use `splat-transform` 3.13.1. Run
  `npm ci --prefix tools/splat-transform` again after updating. Decimated cleanup output clamps
  opacity to 1, `.sog` exports stay in format 2, and cleanup can now write very large or very small
  opacity values as infinity ([#1190](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1190)).
- The guides and two empty states name the current screens instead of the old tabs
  ([#1177](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1177)).
- **View** is one section with **Scene**, **Map** and **Side by side**; switching keeps the scene
  loaded. Side by side replaces the Split View button ([#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136)).
- Distance and Area are off, like the other measuring tools, in a scene with no proven scale or
  location; they no longer report scene units ([#1136](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1136)).

- **Overview** opens with the best result so far (3D scene, map or frames) and a button to it, then
  the session's state and next step. The 3D logo banner shows only when no session is selected ([#1134](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1134)).
- A session with no located photo no longer shows an empty map. It says why and links to GPS Sync,
  Frames and, when there is one, the 3D scene, and **View** opens on 3D for such a session ([#1134](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1134)).
- Downloads and layers that cannot work yet say why on screen. Text that applies to any footage
  says "capture" instead of "flight" ([#1134](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1134)).

- The 14 tabs are now four places, **Projects**, **Plan**, **Activity** and **Settings**, and five
  session sections, **Overview**, **Frames**, **Reconstruct**, **View** and **Export**. Old `?tab=`
  links still work. The user manual lists where each tab went ([#1133](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1133), [#1156](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1156)).
- Every screen shows the same session status and next step, and a failed run is no longer shown as
  complete ([#1132](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1132), [#1154](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1154)).
- Error messages stay until dismissed. Settings are labelled for screen readers, and the first Tab
  press offers **Skip to content** ([#1131](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1131), [#1155](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1155)).
- Text and buttons in both themes meet the WCAG AA contrast level, and viewer panels no longer use
  very small text. Glass, tilt and glow effects are gone. The reduced-motion setting now also
  covers panel and tab animations ([#1130](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1130), [#1145](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1145)).
- Fonts ship with the app, so opening it no longer contacts Google ([#1130](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1130), [#1145](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1145)).
- **Settings** accepts guided feature matching, which the app already suggested when photos did
  not register but refused to save ([#977](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/977), [#1149](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1149)).
- The status strip names the remote worker, cancelling, cancelled and archived states in plain
  words, and upload errors read like other API errors ([#982](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/982), [#1144](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1144)).
- Geotagging without `--frame-rate` runs FFmpeg once per video instead of twice ([#980](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/980), [#1143](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1143)).

### Fixed

- **Storage** no longer offers the app's own database for deletion. A clean-up starts with nothing
  selected, names the sessions that lose original photos, and says which files move and which are
  deleted for good. In the API, `/storage/files` refuses `directory=data` with `422`, and
  `apply-policy` accepts and returns a `preview_id` ([#1238](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1238), [#1239](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1239)).
- **Projects** has **All projects** and **No project**, so sessions without a project can be found. A bulk
  delete lists the sessions and projects it removes before it runs. **Replace** can no longer clear all
  tags when the field is empty ([#1240](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1240), [#1241](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1241)).
- A server that has stopped no longer looks like an empty project or a missing scene: the screen says
  that loading failed and offers a retry. **Settings** cannot save values that did not load, and a
  local run starts when the browser is offline ([#1245](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1245)).
- **Export** says when a share link opens only on this computer, and has **Copy link**. Creating a link
  prepares the point cloud, so the shared page offers only downloads that work. This can take
  longer on a large scene. In the API, a shared scene's `pointcloud` can be null ([#1242](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1242)).
- Training on a Mac no longer uses picture sizes that its trainer handles wrongly, which could leave
  a blurred or damaged scene marked as complete. A strip at the right and bottom edge is left out, at
  most 63 pixels of the original, and small pictures train at a higher resolution. Your photos are not
  changed ([#1202](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1202)).
- Geotagging no longer writes a wrong height for older DJI subtitles. The third number in
  `GPS(…)` is a satellite count and was used as the height; the height now comes from `H`,
  `BAROMETER` or `Hb`. When a recording stored no height, the frames get a position and no
  altitude, with a warning, instead of 0 m. Syncing a DJI flight log that has no heights keeps
  each photo's own height instead of writing 0 m. Matrice 300 and `RTK (…)` subtitles are read, and a
  position outside latitude ±90 or longitude ±180 is dropped with a warning. Geotag frames from
  the affected subtitles again.
- Importing a DJI `.txt` flight log reads the height above take-off and the time of each point. It
  used the height above sea level, which made footprints too large, and gave every point the same
  time. Upload those logs and sync them again.
- A 3D scene no longer turns almost empty from some places. Splats far away, such as sky, were painted
  over everything near ([#1060](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1060)).
- A Potree export, WebODM package or set of GIS project files that fails part-way no longer leaves
  a half-written result, or replaces a good one. A hung ffmpeg, ExifTool or PotreeConverter is now
  stopped and reported ([#939](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/939)).
- Scenes trained on a Mac no longer pick up magenta in thin areas such as the sky. The trainer
  now draws over black, as it already does on an NVIDIA GPU ([#1186](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1186)).
- A new flythrough replaces the one in flight, an interrupted recording is no longer downloaded
  as if it were finished, and choosing another tool closes an open annotation label ([#1175](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1175)).
- Maps zoom to multi-part footprints and footprints with heights, the **Compare** diff follows the
  theme and marks removed cells with a cross, and the Tesla viewer draws the camera path over the
  scene ([#1175](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1175)).
- Headings and messages use the current screen names, and long addresses stay inside their
  **System Health** card ([#1175](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1175)).
- The install page now lists the ways to install that exist, what each cannot do and which warning to
  expect. The commands start an app that finds its backend, and `./dev.sh` and `./run.sh` run after
  a fresh clone
  ([#1206](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1206)).
- **Compute semantic labels** and the user manual now say that the default model's licence is for
  research or evaluation only
  ([#1206](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1206)).
- Longitude exactly +180 no longer fails; a damaged stored geo-transform is refused with a plain
  message instead of failing later ([#1173](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1173)).
- The Mac download no longer contains GPL video libraries (`libx264`, `libx265`) and FFmpeg, which came
  with OpenCV and were never used. It is also smaller. FFmpeg is still installed separately, as before
  ([#1203](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1203)).
- Storage cleanup reports a deleted file once when the database cannot be updated, carries on, and
  records it on the next run ([#1173](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1173)).
- A share bundle skips an artifact path that is a directory. Restoring refuses a file that is not a
  session archive, one from a newer format, or one with duplicate names ([#1173](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1173)).
- A DJI log that cannot be read, and `dvg-pipeline` coverage without the app, say so in plain
  words ([#1173](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1173)).
- COLMAP uses only as many threads as fit in free memory while it reads photos, up to **COLMAP
  threads** in Settings. If the system still stops it, the error says that memory probably ran
  out ([#1165](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1165)).
- On Linux and WSL, a COLMAP built without CUDA uses the CPU when the display does not respond.
  It used to crash ([#1166](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1166)).
- The run log no longer suggests a lens model that 3D scene training rejects, and a run set to
  such a model stops before COLMAP starts instead of after it ([#1167](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1167)).
- A flythrough that fails no longer leaves a partial video behind, and it shows FFmpeg's own
  error ([#1168](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1168)).
- Long COLMAP errors keep their last lines, where the reason is. Stopped runs no longer show a time
  remaining, and runs without a 3D scene no longer offer **View result** ([#1137](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1137), [#1157](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1157)).
- Labels no longer overlap in the **Review** toolbars and the map's download buttons, and the
  **Compare** form fits a 375 px wide screen ([#1156](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1156)).
- The Splat Viewer says so when the library that draws annotations, measurements and coverage gaps
  cannot load. They used to be missing without a message ([#981](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/981), [#1150](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1150)).
- Point-cloud export and coverage gaps refuse a truncated or big-endian PLY file with a clear
  message instead of reading it wrongly ([#977](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/977), [#1149](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1149)).
- COLMAP text files are read as UTF-8 on every system, so accented photo names no longer
  depend on the computer's own text encoding ([#977](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/977), [#1149](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1149)).
- A coverage gap or waypoint with missing coordinates no longer crashes the plan panel ([#983](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/983), [#1147](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1147)).
- Storage cleanup no longer loses track of files it moved to the archive. If saving fails after a
  move, that item goes back where it was and the rest of the cleanup continues. Before, moved
  files could be reported as failed or left out of the archive's `manifest.jsonl`.
- Survey reports no longer claim that a PDF tool is missing ([#978](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/978), [#1146](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1146)).

### Internal

- Metal training met the preregistered quality thresholds against CUDA on one public scene, with an
  M5 Mac and an RTX 3050 Ti laptop ([result](docs/benchmarks/cuda-metal-heldout-parity.md#result-2026-12-24-pass)). It stays experimental ([#784](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/784)).
- The CUDA benchmark no longer crashes on its fixed background, and its CI job looks for gsplat's
  compiled extension in the right place ([#1161](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1161), [#1162](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1162)).
- The reconstruction service and routes are packages with one module per stage or subresource.
  API paths and responses are unchanged. Import from the submodule, such as
  `backend.services.reconstruction.pipeline` ([#977](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/977), [#1149](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1149), [#1151](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1151)).
- The Splat Viewer tab is split into components and hooks around a typed `SplatViewerHandle` ([#981](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/981), [#1150](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1150)).
- Ruff rejects functions over complexity 15 ([#979](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/979), [#1148](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1148)), and the frontend builds with
  strict types, checked indexed access and promise lint rules ([#983](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/983), [#1147](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1147)).
- Unused backend code and duplicate map-coordinate helpers are gone ([#978](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/978), [#1146](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1146)).
- A library call inventories TeslaCam folders or clips without changing them: camera groups,
  quarantined files, and each clip's codec, frame timestamps, hash and state. Nothing in the app
  calls it yet ([#1053](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1053)).
- A library call lines up the cameras of one TeslaCam drive or event and reports a chosen time
  window: each camera's original frames, offsets and the evidence for them, missing intervals and
  which solvers the window qualifies for. It reads the telemetry in H.264 clips where there is
  any. The inventory no longer counts a discarded packet as a frame. Nothing in the app calls it
  yet ([#1054](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1054)).

## [3.5.0] — 2026-12-23

### Upgrade actions

- `config.yaml` is checked at startup. A value of the wrong type, such as text where a number
  belongs, stops the app with a message that names the setting. Some of these used to be
  ignored. Unknown, retired and blank settings are still accepted ([#966](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/966), [#1112](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1112)).
- New databases are created in `data_dir`. A database already in the app's own `data/` folder
  stays in use, with a warning in the log if `data_dir` points elsewhere. `DATABASE_URL` still
  wins. If your database is in a custom `data_dir`, move the file before changing that
  setting, or the app starts with an empty one ([#966](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/966), [#1112](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1112)).
- A `dvg-pipeline` geotag job without `frame_rate` now fails if its frames do not match the
  video's length, as `drone-video-geotagger` already did. Set `frame_rate` to the rate you
  extracted at ([#972](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/972), [#1109](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1109)).

### Added

- **Distance from edge** in the Plan tab, and `edge_distance_m` in the plan API, keep survey
  routes that many metres inside the drawn area and away from its holes. The default of 0
  leaves plans unchanged. Only flagged crossings between separate parts may come closer.
  Parts of the area narrower than twice the distance get no lanes, so check the map. It has
  not been tried in a flight app or on a drone ([#1102](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1102), [#1118](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1118)).
- **Profile** and **Volume** in the Splat Viewer work again for georeferenced reconstructions
  with a trained splat. They read surface heights in metres, show missing data as gaps and
  refuse a volume with too little data. They have only been tested on synthetic splats, so
  check them against something of known size ([#1009](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1009), [#1119](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1119)).
- **Follow terrain** in the Plan tab, and `terrain_follow` in the plan API, keep the set height
  above the ground. This needs a terrain model in metres that covers the whole route; without
  one, no plan is made. KML and GPX heights are then metres above sea level, not above takeoff,
  so check how your flight app reads them. It has not been tested with a real terrain model,
  flight app or drone ([#1011](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1011), [#1110](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1110)).
- Re-fly plans list each gap's area and how much of it the planned lanes cover ([#1011](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1011), [#1110](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1110)).
- Each `dvg-pipeline` run writes a log file to `--log-dir`, which used to stay empty ([#972](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/972), [#1109](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1109)).

### Changed

- Geotagging long flights is much faster, with the same positions. Placing 3,600 frames from a
  30-minute recording took under 0.01 s instead of about 4.5 s ([#976](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/976), [#1117](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1117)).
- Listing projects, checking an import for duplicates and exporting a GeoPackage use a fixed
  number of database queries, however much data there is ([#974](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/974), [#1116](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1116)).
- Measurement and annotation clicks in the Splat Viewer land on the reconstructed surface,
  including slopes, roofs and walls. A click with no surface under it places no point. Within
  about 10 cm of an edge a click can land on what is behind, so check the height shown.
  Distances and areas measured in earlier versions may be wrong ([#1009](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1009), [#1125](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1125)).
- **Distance** in the Splat Viewer shows horizontal and slope length, and **Area** is labelled
  as horizontal ([#1009](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1009), [#1125](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1125)).
- Coverage overlap and change detection between reconstructions are faster, with the same
  results. Overlap for 2,000 photos on a survey grid takes 0.5 s instead of 4.5 s
  ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1122](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1122)).
- Splat cleanup finds stray points with an exact search. 200,000 points take about 0.4 s
  instead of over 4 minutes ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1123](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1123)).
- CUDA training sizes its first neighbour search to the free GPU memory. Starting sizes can
  differ slightly from earlier versions. This has not been run on a CUDA device
  ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1123](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1123)).
- Imports read each photo once for quality scoring, which makes scoring about 1.7 times faster.
  Repeated quick reports reuse feature matching until an image file changes ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1124](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1124)).
- Tool versions in the resource panel are checked once a minute instead of on every refresh
  ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1121](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1121)).
- Coverage gaps in the Splat Viewer draw much faster on large sites ([#976](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/976), [#1125](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1125)).
- A new `processed_dir` takes effect after a restart. Until then the app keeps using the
  current folder ([#966](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/966), [#1112](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1112)).
- Resetting settings keeps `data_dir`, because it also locates the database ([#966](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/966), [#1112](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1112)).
- The Settings tab checks mission values against the backend's limits before saving ([#1011](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1011), [#1110](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1110)).
- Job and reconstruction statuses are published in the API schema, and job history can be
  filtered by Cancelled and Archived ([#967](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/967), [#1111](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1111)).
- The Metal preset benchmark runs each candidate in its own process, so memory figures are per
  candidate. New results are not directly comparable with earlier ones ([#973](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/973), [#1108](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1108)).
- The **COLMAP** storage cleanup rule now deletes only the feature database of finished runs.
  It used to look in a folder nothing writes to, so it never freed space ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- `PATCH /images` rejects flags other than `good`, `blurry`, `dark`, `bright`, `no_gps` and
  `unscored` with HTTP 422 ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- Unexpected errors return a short message and an error ID to look up in `logs/backend.jsonl`,
  not the raw exception text ([#1004](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1004), [#1105](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1105)).
- `GET /images` adds `timestamp_has_zone`. When it is `false`, `timestamp` is the camera's
  local time and has no offset. Photos already imported keep their times. Migration 0020 adds
  the column ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).

### Fixed

- The flight weather check no longer reads missing wind, gust, rain or temperature data as 0.
  It names what is missing and asks you to treat conditions as unverified, instead of saying
  they look good ([#1128](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1128)).
- A server response that starts but never finishes now times out after two minutes, and a
  GeoJSON export that cannot load the images shows the error instead of "No GPS images to
  export" ([#1128](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1128)).
- Splat cleanup no longer removes good points from long, narrow scenes. One invalid position or
  size no longer empties the whole model ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1123](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1123)).
- A slow disk no longer holds up the rest of the app during a browser upload, and a failed
  chunk can be sent again ([#975](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/975), [#1121](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1121)).
- Measurement outlines, annotations, coverage gaps and semantic labels are drawn in the Splat
  Viewer. They were never shown before. Placing a point no longer moves the camera, and
  turning the view no longer adds a point ([#1009](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1009), [#1119](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1119)).
- Frames taken less than once a second get the exact rate when their count fits only one whole
  number of seconds. The last frames could be about 1 s off. For other intervals, set
  `--frame-rate` ([#1115](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1115)).
- Restoring a session archived during a mesh, flythrough, semantic or orthomosaic job marks
  that output as failed. Mesh and flythrough exports could not be started again before
  ([#1115](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1115)).
- Photo times are converted to UTC when the photo records its time zone or GPS time. They were
  stored as if the camera's local time were UTC, which put GPS Sync hours off
  ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- Archiving raw frames updates the session, so its photos can still be opened and
  reconstructed. Photos in use by a running reconstruction are left alone ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- An import that fails or is cut short by a shutdown keeps its photo count and is marked as
  failed in the session log ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- The usable photo count follows edits made in Review ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- Reconstruction says which original photos are missing, for example when a memory card has
  been removed ([#969](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/969)).
- An unreadable file no longer breaks the Storage page, and failures that used to be hidden
  are logged with their cause ([#965](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/965), [#1105](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1105)).
- `config.yaml` is read as UTF-8, so folder names with accents work on Windows ([#966](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/966), [#1112](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1112)).
- `dvg-pipeline` gives the same tags and GPS warnings as `drone-video-geotagger`, and its import
  check no longer counts photos that lack a latitude or longitude ([#972](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/972), [#1109](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1109)).
- Frames extracted several seconds apart are no longer rejected as not matching the video's
  length ([#972](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/972), [#1109](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1109)).
- A training error is no longer recorded as a finished reconstruction because of its wording,
  and runs on a remote worker are labelled in the Reconstruct tab ([#967](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/967), [#1111](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1111)).
- The held-out parity benchmark loads on Windows and removes the files it unpacks ([#973](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/973), [#1108](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1108)).
- The header wraps to a second row instead of overlapping its tabs, and Review shows every
  button on each photo when there are many ([#1129](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1129)).
- A session imported while a project is selected now belongs to that project and stays selected.
  Sessions lost this way can be found with **Search sessions** and moved with **Bulk**. A project
  without sessions no longer shows a session from another project ([#1129](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1129)).
- A failed reconstruction shows **Failed** in the status bar and on the phone page, not
  "Complete" ([#1129](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1129)).
- **Go to Import** opens the import dialog, the map's zoom buttons and basemap list can be
  clicked, and Compare starts with two different runs ([#1129](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1129)).

## [3.2.0] — 2026-12-22

Read the [upgrade steps](release-notes/v3.2.0.md#upgrading) before migrating from v3.0.0.

### Upgrade actions

- Check `DATABASE_URL` before startup. Only SQLite is supported. Servers configured
  with a different backend now stop before loading a driver ([#1074](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1074)).

- Supply checkpoint easting and northing in the reconstruction's UTM zone. Checkpoints,
  target-area splat crops and Cesium ion uploads require a geo-transform (HTTP 422 if absent).
  Comparisons require georeferencing on both sides. Local-only share bundles omit `tileset.json` ([#1000](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1000)).
- Docker now runs as UID/GID 1000. Check write access to the app's data, imports, processed,
  exports and logs mounts. Source users of the optional splat tool must run
  `npm ci --prefix tools/splat-transform` to install the pinned CLI before use ([#998](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/998)).
- Geotagging uses ffmpeg's original numbering. Pass `--start-number 0` for zero-based frames
  and `--frame-rate` for trimmed sets so gaps preserve elapsed time ([#987](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/987)).

- Let remote reconstructions finish or cancel them before upgrading. A session can now have
  only one live run. Migration 0019 keeps the newest and marks older ones failed, but it
  cannot stop a job on a remote worker ([#1007](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1007), [#1092](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1092)).
- `rclone` backup copies now stop after one hour. Set `backup.rclone_timeout_seconds` higher
  if yours take longer ([#968](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/968), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).
- Deleting the last session that uses a browser upload now deletes the app's copy of those
  photos. Folders imported in place are kept ([#1008](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1008), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).

### Changed and fixed

- Reconstructions now run in the Docker image. COLMAP crashed at feature extraction because it
  tried to use a GPU. Linux systems with no display and a COLMAP built without CUDA now use the CPU.
- Imported photos keep fractions of a second. Frames extracted at 2 fps or more no longer
  trigger a false duplicate-timestamp warning. Import existing sessions again to update them.
- The documented ffmpeg command now uses `round=up`. Plain `fps=N` picks each frame about half
  an interval late, which put positions about 2 m off at 2 fps and 9 m/s.
- Starting a second reconstruction for a busy session returns HTTP 409, including dense
  reruns and requests that arrive together ([#1007](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1007), [#1092](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1092)).
- Orthomosaic exports run through the job queue, so they appear in Jobs, can be cancelled
  and survive a restart while queued. A duplicate start returns 409 instead of 422
  ([#967](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/967), [#1092](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1092)).
- The Compare tab lists saved comparisons and can delete them. Blocked deletes point there.
  Cancelling or interrupting a comparison no longer leaves it running forever ([#1010](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1010),
  [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094), [#1092](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1092)).
- Mesh exports, flythroughs and semantic labeling can be started again after a cancel or a
  restart. Jobs already stuck are released at the next startup ([#1093](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1093)).
- Session archives, GeoPackages and plan KML/GPX files are replaced only when complete.
  WebODM uploads open one image at a time, and reading plan segments no longer writes files
  ([#968](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/968), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).
- Cancelling a reconstruction asks for confirmation. Quick measurement clicks keep both points,
  and Escape closes the import window when progress is unavailable ([#971](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/971), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).
- `NaN` and `Infinity` in a JSON body return 422 instead of 500 ([#1006](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1006)). Annotations check
  coordinates and color, and a defect saves together with its image links ([#970](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/970)). Pipeline
  job specs reject invalid geotag start numbers and frame rates ([#1012](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1012), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).
- The storage summary API reports browser uploads that no session uses ([#1008](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1008), [#1094](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1094)).
- The optional semantic labeling group now requires Transformers 5.25.0 or newer ([#1088](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1088)). Frontend tests use parse5 8.1.1.
- The macOS/Linux and Windows source launchers point the web app at the running API ([#985](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/985)).
- Upload cleanup and cancellation protect imports in progress and files already imported
  ([#988](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/988)). Images that cannot be scored are marked `unscored` and unusable. Find them with
  the Review filter ([#990](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/990)).
- GPS Sync accepts CSVs with a byte-order mark, skips missing and (0, 0) GPS fixes and
  recomputes footprints for moved frames. Supply **Flight start (UTC)** for relative logs ([#991](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/991)).
- Survey lanes follow the drawn polygon. Overlap and mission buffer fractions must be
  below 1.0 ([#992](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/992)). New plans route transits around concavities
  and holes, flag crossings between disconnected areas and include the route in battery
  estimates ([#1005](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1005), [#1077](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1077)).
- Reconstruction handles duplicate filenames and keeps queue status in sync. Remote
  workers must provide the shared splat before reporting completion ([#999](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/999)). Splat Viewer disables Profile and Volume until surface
  heights are available ([#1001](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1001), [follow-up #1009](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1009)).
- Survey reports show zero frames for empty sessions. Checkpoint validation distinguishes
  missing, unreadable and empty surfaces
  ([#989](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/989)). Survey reports support GET, WebODM ZIP downloads work, and the UI prevents
  duplicate share submissions and lets you list and revoke links ([#997](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/997)).
- The optional splat cleanup and compression endpoints use the locked CLI, verify output
  before replacing previous files and support SPZ, SOG and compressed PLY exports
  ([#1003](https://github.com/BrandonRobare/telemetry-frame-mapper/issues/1003), [#1077](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1077)).
- ODM georeferencing CSV exports escape formula-like cells ([#986](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/986)). Shared artifact paths
  are relative to the bundle. New share keys have restrictive permissions, DJI keys stay
  out of command arguments, Cesium upload URLs are checked and session errors expose
  less internal detail ([#998](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/998)).
- Migration 0005 handles databases from before projects existed ([#993](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/993)). Failed deletes
  preserve artifact files. A comparison reference blocks deletion with HTTP 409. Remove
  an unwanted comparison explicitly before retrying ([#994](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/994)).

### Maintenance

- CI runs the dependency audits after the tests, so an advisory no longer hides test results ([#1091](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1091)).
- Browser uploads now report when the completed session is unavailable. The frontend
  uses checked-in OpenAPI types and verifies CSV and GeoJSON export contracts ([#1076](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1076)).
- Added migration coverage for shipped SQLite schemas ([#1074](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1074)), deterministic
  worker tests ([#1075](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1075)) and updated the pinned workflow actions ([#1079](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1079)).
- Developers can convert a single instant from an existing local Dashsplat release
  and inspect it in a separate loopback build ([#1081](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1081), [#1082](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1082)).

- Added a read-only inspector for local Dashsplat scene metadata and synthetic fixtures
  ([#1073](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1073)). The [release roadmap](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1078) describes the remaining TeslaCam work.
- Added an audit and remediation plan ([#984](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/984)), expanded dependency checks and adjusted
  update scheduling ([#1016](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1016), [#1017](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1017)). Updated dependencies and CI actions ([#1002](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1002), [#1039](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1039),
  [#1028](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1028), [#1040](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1040), [#1072](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1072)).
- Classified Python tests by level and area and split the frontend test projects with
  additional feature coverage ([#1018](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1018), [#1019](https://github.com/BrandonRobare/telemetry-frame-mapper/pull/1019)).

## [3.0.0] — 2026-09-27

Cross-platform acceleration release. Full details in `release-notes/v3.0.0.md`; highlights:

### Added

- arm64 macOS application bundle with Finder/Homebrew tool discovery, packaged smoke isolation,
  and a Finder-launch UI entry point (#833, #859, #832).
- Experimental native Apple-Silicon Gaussian training through the optional `msplat` backend, with a
  COLMAP-frame-preserving export, selected-submodel loading, and a validity gate that rejects
  non-finite output before it can be recorded as success (#783, #851, #854, #855). The CUDA
  parity work tracked by #850 remains open (#784, #853).
- Structured accelerator contract with platform-correct setup hints (#787, #788).
- Per-frame CPU semantic segmentation that tolerates score-less pipeline output (#844).

### Changed

- Version metadata, lockfiles, installer identity, and release notes synchronized to 3.0.0 (#861).
- Source-launch launchers now run `npm ci`, sync with `--inexact` so optional dependency groups
  survive, and point the dev frontend at the backend via `VITE_API_URL` (#803, #858, #873).
- Thumbnails resolve through the backend image endpoint and are id-prefixed so case-variant
  sibling names cannot overwrite each other on macOS (#831, #857, #876).
- Spreadsheet-formula prefixes in CSV exports are neutralized (#863).

### Fixed

- COLMAP 4.x guided matching/global-mapper option namespaces (#856).
- Post-import Quick QA state retention and terminal import progress (#860).
- Bundled apps reconcile an existing app-data `config.yaml` with the release defaults on
  launch, quarantining only retired keys (#871, #927).
- LAZ point-cloud export works with laspy 2.x, and LAS/LAZ exports are written atomically so a
  failed export is not cached (#930).
- Metal training rejects truncated, trailing-byte or empty COLMAP binaries and overflowing
  float32 quaternion norms; COLMAP readers report truncated records as `ValueError` (#925).


## [2.0.5] — 2026-09-03

UX, accessibility and durability release. Closes the v2.0.5 milestone; no new product surface.

### Added

- The database is snapshotted before startup migrations, into `pre-migration/` beside it, with bounded retention via `backup.pre_migration_keep` (default 3). A failed snapshot blocks startup; a fresh database or one already at head is skipped (#680).
- A documented and tested restore path: `verify_backup` re-hashes every manifest entry and rejects missing, resized, re-hashed, unrecorded or path-escaping files, with a round-trip test that restores a v2.0.2 database to current migration head, plus the secrets step backups deliberately strip (#610).
- A 24x24 stepper beside the GPS Sync offset histogram, so an offset is selectable without aiming at a 4-pixel bar (#606).

### Fixed

- Every interactive control meets the WCAG 2.2 AA 24x24 minimum target size, applied as an app-wide floor and mirrored in the shared `Button`; undersized controls on the Session Log went from 10 of 32 to 0 of 32 (#606).
- Session Log tables scroll in their own box instead of spilling onto the page and being clipped at 320 px, which had put their delete buttons out of reach; page overflow there went from 201 px to 4 px (#606).
- Deleting a defect, flight entry or splat annotation asks for confirmation, names the specific row, and reports a refused delete instead of silently leaving the row on screen; mutations that lacked error handling now surface failures (#590).
- Alembic's `fileConfig()` no longer disables the configured `backend` logger, which silenced the JSONL application log for the rest of the process on every startup that upgraded an existing database (#610).
- One session row with a `NULL` `folder_path` no longer 500s the entire session listing (#795).
- Removed the dead `reconstruction.presets.*.max_frames` key, an editable, validated settings field that nothing consumed, so a frame cap an operator set was silently ignored (#776).
- An installed PWA no longer pins itself to an old build: navigation is network-first, a successful response refreshes the cached shell, and the cache name is tied to the release version (#588).

### Changed

- Tab modules load on demand, and Leaflet is no longer force-grouped into a chunk the entry HTML modulepreloaded on every route. The entry chunk drops from 608 kB to 210 kB (gzip 173 kB to 65 kB) and `/mobile` from 1070 kB to 450 kB decoded (#594).
- The offline claim was removed rather than faked: hashed JS/CSS chunks are not precached, so the service worker is a navigation fallback, not an offline app. `docs/USER-MANUAL.md` now states this (#588).

### Upgrade

- No new migration; the last was `0016` in v2.0.4.
- New optional key `backup.pre_migration_keep` (default 3). Existing `config.yaml` files work unchanged.
- An existing `config.yaml` that still carries `max_frames` keeps working, but the value is inert and `GET /settings` echoes it until removed by hand (#804).
- Installed PWA clients pick up this release on their next online navigation, and `skipWaiting()` still swaps the worker in immediately.

## [2.0.4] — 2026-08-30

Subsystem-correctness release for defects found after v2.0.3 across reconstruction, export, storage lifecycle, uploads, the frontend, and the CLI.

### Fixed

- Splat training uses the sub-model the geo-transform came from, failures are recorded as failures, flythrough rendering neither deadlocks nor ignores cancellation, and a failed splat transform is no longer reported as success (#624, #625, #626, #645, #733).
- Semantic labelling runs inside the GPU-capped job queue, a retry cannot resurrect a cancelled job, and the `quick` preset selects a real COLMAP matcher (#630, #634, #667).
- Orthomosaic export preserves colour, writes atomically, and indexes rows from `y_max`; GCP lists match ODM's format; LAS export is bounded; elevation guards run before the work they protect (#627, #628, #629, #633, #636, #639).
- Footprints derive their UTM zone from the flight, share-bundle/USD ZIPs and concurrent bundle downloads are atomic, WMS capabilities answer before an orthomosaic exists, and DEM sampling failures surface (#640, #641, #646, #682, #684).
- Storage lifecycle deletes what disk pressure requires, escapes `LIKE` matching, and clears database paths it sweeps; TargetArea geometry and short DJI CSV rows are validated (#638, #642, #643, #644, #683).
- Browser uploads bound chunk reads, serialize quota reservation, and complete idempotently; WebODM and Cesium ion transfers stream instead of buffering (#585, #601, #602, #637).
- Flight-log offset preview is bounded, foreign-key filter columns are indexed, the SSE stream is async, path confinement is one guard, and share-unlock throttling holds the single-process contract (#635, #647, #648, #650, #652).
- Remote reconstruction status, session switching, per-tab error boundaries, map panning, slope overlay caching, splat orbit performance, job-history search, dead layer toggles, and profile SVG export all behave correctly (#649, #655, #656, #662, #663, #664, #665, #666, #681).
- CLI pipeline status is truthful, SRT parsing keeps partial blocks and DJI's `longtitude`, bare altitudes are not treated as relative, UTF-8 applies to every frame and file, `piexif` absence no longer hides GPS, audit timestamps are UTC, and SRT extraction selects the subtitle stream (#583, #674, #675, #676, #677, #678, #679, #685).
- `dev.sh` and `dev.bat` route through the validated deployment bind (#632).

### Changed

- Windows-sensitive pytest suites now run on Windows in CI, not only the packaging smoke (#651).

### Upgrade

- Upgrade the complete source checkout or Windows installation; `frontend-dist.zip` alone does not install backend, CLI, migration, or packaging fixes.
- Back up the SQLite database, configuration, and required artifacts before restart. Startup applies migration `0016`, which adds 13 indexes; it is additive and measured at 85 ms on a 400,000-image database.
- See [release-notes/v2.0.4.md](release-notes/v2.0.4.md) for the full upgrade and rollback procedure.

## [2.0.3] — 2026-08-13

Maintenance release for blocking correctness, data-integrity, deployment, and release-verification defects found after v2.0.2.

### Fixed

- Existing databases now migrate the missing orthomosaic and footprint columns; worker crashes and queued cancellations no longer strand reconstruction rows; invalid mission altitude cannot hang lane generation (#621, #622, #623).
- Settings writes and response reads are serialized on Windows; project import/deletion and session restore paths are confined and cleaned up safely (#584, #587, #600, #603, #653).
- Nested browser imports, GPS flight-log uploads, and selected battery-segment KML/GPX downloads complete with the correct backend contracts and data (#595, #596, #597).
- The frontend uses a same-origin-aware API resolver; public share views boot under PIN lock without exposing non-share routes; Docker rejects an unauthenticated LAN bind by default (#586, #598, #604, #631).
- Malformed mission geometry, cancelling jobs, edited storage rules, Review-tab Escape, and insecure-origin toast IDs no longer crash, mislead, or discard work (#605, #654, #657, #658, #659).
- CLI geotagging preserves no-fix intervals, signed altitude, real video/frame timing, and creation times with negative or compact UTC offsets (#670, #671, #672, #673).
- Pytest databases are isolated; the Windows bundle includes Alembic assets; the wheel contract and PEP 735 development instructions are explicit (#591, #599, #608, #660).
- Locked runtime dependencies, pinned release actions, and complete reusable release verification now gate publication (#592, #607, #609).

### Changed

- PIN/share documentation now matches the implemented public-share trust boundary (#661).
- Compatible pinned Python and frontend dependencies were refreshed (PR #581).

### Upgrade

- Upgrade the complete source checkout or Windows installation; `frontend-dist.zip` alone does not install backend, CLI, migration, or packaging fixes.
- Back up the SQLite database, configuration, and required artifacts before restart. Startup applies additive migration `0015`.
- See [release-notes/v2.0.3.md](release-notes/v2.0.3.md) for the verified upgrade and full-backup rollback procedure.

## [2.0.2] — 2026-08-09

Narrow security-maintenance release for the 2.0.1 source payload.

### Fixed
- Compatible frontend dependency remediation, reconciled Python package metadata, and session-archive restore path confinement (#566, #568, #569).

### Changed
- Documented the supported single-process API authentication topology (#567).

### Upgrade
- **Backend fixes require the v2.0.2 tag/source archive upgrade path.** `frontend-dist.zip` is a supplemental compiled frontend asset; replacing it alone does not update the backend.

## [2.0.1] — 2026-07-28

Fixes for defects the 2.0.0 verification walkthrough surfaced, plus the remainder
found immediately after tagging. Two of these left v2.0 headline features
unusable.

### Fixed
- **Orthomosaic export exhausted memory on an ordinary reconstruction** (#545). A completed 73-frame survey asked for a 26246×35183 grid and aborted with "Unable to allocate 20.6 GiB". This also blocked the tile server — `/tiles/{id}/wmts/...` returned `409 Orthomosaic export is not complete`, making WMS/WMTS unreachable. The raster extent now ignores splat floaters far outside the surveyed area (they were defining the bounds, both inflating the pixel count and shrinking the actual subject to a speck), and the output coarsens to a pixel budget instead of failing. The same guard #499 added for elevation exports.
- **`+ New Project` did nothing** (#549). The handler was an empty function and no `POST /projects` existed in the frontend, so multi-project workspaces could only be used through the API. The button also disappeared once a project existed, so there was no way to create a second one. Creating a project is now an inline flow in the project picker, and a duplicate name surfaces the API's 409 rather than failing silently.
- **System Health was unreachable on a fresh install** (#548). The Jobs tab returned early when there were no jobs, skipping the resource bar and the dashboard that reports whether ffmpeg, exiftool, COLMAP, torch and gsplat were detected — the first-run diagnostic screen only appeared *after* a reconstruction had succeeded.
- Mission-plan KML/GPX were written beside the package instead of the configured `exports_dir` (#550), so `/storage/summary`, the disk-lifecycle policy and artifact backup never saw them and nothing cleaned them up. The same fix #195 applied to WebODM exports.
- Split View opened on a hardcoded map centre roughly 680 km from the reconstruction, and only corrected itself once the 3D camera moved (#551). It now centres on the reconstruction's geo-transform.
- The GPU/VRAM readout depended on `pynvml`, which was declared as a deprecated distribution that warns on import; switched to the maintained `nvidia-ml-py`, which provides the same module (#547).

## [2.0.0] — 2026-07-27

1.0 shipped a working pipeline for one operator on one machine. 2.0 turns it into a platform: multi-project workspaces, authentication and share links, a crash-safe job queue that can dispatch to a remote GPU worker, first-class GIS/3D export formats, and a headless CLI that runs the whole video → splat pipeline with no UI. 121 issues across seven milestones.

The major bump is driven by the platform surface rather than by API removals; the only hard break is the Python floor (3.10 → 3.11).

### Breaking
- **Python 3.10 is no longer supported.** `requires-python` is now `>=3.11` (3.10 reaches end of life in October 2026). `pyproj` is pinned to `>=3.7.2` as part of the same bump (#533).
- The WebODM export is named for what it is — georeferencing CSV only — rather than implying a full ODM package (#196). The complete package export with an options manifest is the separate `POST /export/webodm-package` route (#207).

### Added

#### Platform
- **Multi-project workspaces** (#302): sessions, reconstructions, and exports are scoped to a project, with project switching in the UI and project-scoped API routes.
- **Persistent, crash-safe job queue** (#306): jobs survive a backend restart, with atomic claim semantics and a stale-job reaper.
- **Remote/networked GPU worker** (#378): dispatch COLMAP and splat training to a separate GPU host over HTTP, with progress polling and artifact retrieval.
- **API keys for automation** (#409) and **single-user PIN lock** (#412) for LAN-exposed instances; **self-hosted share links** with expiry and access control (#376) and **public read-only splat-viewer share links** (#301).
- **Config-driven deployment profile** (#410): a `deployment:` block in `config.yaml` sets bind host/port, the CORS allowlist, and trusted hosts, validated at startup. Binding a non-loopback host with neither `pin_lock` nor `api_key` enabled is refused outright unless `allow_unauthenticated_lan` is set.
- **Prometheus metrics** at `/metrics` (#411) and **structured logging with rotation** (#399).
- **Windows installer** (#398): a packaged one-click install for the backend, frontend, and external binary checks.

#### Reconstruction
- **Headless full-pipeline CLI** `dvg-pipeline` (#304): video → geotagged frames → COLMAP → splat, no browser required.
- **ODM alternative reconstruction backend** (#385) and **WebODM API round-trip integration** (#377).
- **COLMAP 4.x modernization** (#340): `spatial_matcher` + `global_mapper` paths where available, with automatic fallback.
- **Semantic Splats** (#331): per-gaussian class labels (ground / vegetation / structure / vehicle / water / other) stored in an atomic NPZ sidecar that never mutates `splat.ply`. Produced by an opt-in background job using a GPU segmentation pipeline (SegFormer-B0/ADE20K → multi-view opacity-weighted vote with gsplat expected-depth rasterization).
  - `prune_order` extracted from `ply_io.prune_by_opacity` so LOD subsets and label arrays stay index-aligned (#334).
  - Lazy `[semantic]` extra (`transformers>=4.48`, `safetensors`) with runtime gating via `/system/resources` `semantic_labeling` workflow (#335).
  - Pure-NumPy voting core (`project_to_view`, `visibility_mask`, `accumulate_votes`, `finalize_labels`), background job runner, atomic NPZ sidecar write, 3 DB columns + Alembic migration, and REST routes for status / summary / binary overlay (#336).
  - Viewer class overlay in the Splat Viewer tab with per-class Three.js `Points` groups, legend chips, and filter toggles (#337).
  - LAS 1.4 / LAZ point-cloud exports now carry real ASPRS classification codes (ground→2, vegetation→5, structure→6, water→9, vehicle→1, other→1, unlabeled→0) when a semantic sidecar is present (#338).
  - GPU smoke-guide micro-check (`render_mode="ED"`) in `docs/SETUP.md` and a quality-expectations section in the user manual documenting the ADE20K aerial domain gap (#339).
- **Reconstruction versioning and re-run lineage** (#372), **multi-flight session merging** into one reconstruction (#288), and **auto re-run with denser frame sampling** over weak-registration areas (#366).
- **Splat cleanup + compression** via `splat-transform` (#341), **outlier/floater cleanup pass** (#293), and **web-optimized export presets** (#365).
- Pre-run quality gates: **preflight dataset quality report** (#206), **feature-matching preflight diagnostics** with a weak-texture warning (#299), **reconstruction diagnostics and fix suggestions** (#205), and a **post-hoc quality scorecard** (#292).
- **Camera/lens calibration profiles** with COLMAP camera suggestions (#211) and a **self-calibration drift report** (#386).

#### Accuracy & measurement
- **GCP / RTK / PPK workflow support** (#204) with a **GCP accuracy report** (RMSE against surveyed control points, #287) and **held-out checkpoint validation** (#294). Pix4D/DroneDeploy GCP file formats are read and written (#395).
- **Volume / cut-fill calculation** on measurement polygons (#286), **cross-section and elevation-profile tools** in the splat viewer (#295), **persisted measurements** with CSV/GeoJSON export (#368), and a **slope heatmap overlay** (#389).
- **Terrain elevation service (DEM)** for planning and footprints (#296), **terrain-following altitude** in mission plans (#297), and **AGL-correct footprints and coverage on sloped terrain** (#298).
- **Upgraded change detection** with alignment and exportable deltas (#209) and **multi-temporal change-trend tracking** across site flights (#367).
- **3–4-up synced comparison grid** for reviewing flights side by side (#404).
- **Shadow / lighting-consistency flagging** (#402).

#### Export formats
- **GeoTIFF orthomosaic** (#305), **DEM/DSM raster** (#374), **GeoPackage multi-layer** (#396), **LAZ compressed point cloud** via `laspy[lazrs]` (#342), and **USD / glTF with georeferencing metadata** (#406).
- **Real Cesium 3D Tiles export** (#373) with **Cesium ion upload** (#408); **Potree export** (#394); **WMS/WMTS tile endpoint** (#397).
- **QGIS/ArcGIS project-file generator** (#375) and a **PDF survey report generator** (#300).
- **Reproducibility manifest** for imports, reconstructions, and exports (#214).

#### Field operations
- **Mobile quick-check PWA view** (#364), **field checklist tab** (#383), and **presentation / narration mode** (#388).
- **Weather / wind go-no-go advisor** on the Plan tab (#362), **RTH / obstacle sanity check** (#382), and a **shutter-interval / overlap calculator** for the DJI controller (#363).
- **GPS-lock heuristic warning on import** (#384), **live coverage-gap overlay during import** (#361), and a **post-landing rapid QA summary card** (#285).
- **One-click re-fly plan generated from coverage gaps** (#289), **multi-battery flight segmentation** (#290), and a **pre-flight lawnmower plan validator** (#291).
- **Defect-flagging categories with linked photos** (#387) and **ML defect detection** (#403).
- **Job-completion desktop/toast notifications** (#380) and a **battery/flight metadata tracker** (#401).

#### Ingest & data management
- **Browser upload / drag-drop import** (#213) with persisted upload state (#282); **SD-card watch-and-auto-import folder** (#371) and an **imports folder watcher** (#400); **cloud-drive import sources** (#405); **DroneDeploy/Pix4D project import** (#407).
- **DJI flight-log import** (IMU / gimbal / battery via a `pydjirecord` subprocess wrapper, #343) and **Autel / Parrot / ArduPilot telemetry parsers** (#379). Encrypted v13+ logs require a DJI developer API key.
- **Session archive/restore bundle** for machine moves (#370), **artifact backup** to an external drive or rclone remote (#381), **scheduled SQLite/config backup** (#393), and a **disk-space lifecycle policy / auto-archive** (#303).
- **Cross-session search** (#390), **bulk session operations** (#391), **duplicate-import detection** (#392), and **session tagging with free-text notes** (#369).
- **External binary and GPU health dashboard** (#212) and **configurable basemaps with offline map support** (#215).
- Enhanced **flight-log sync** with offset tuning and interpolation (#210); broader **DJI XMP** (#191) and **DJI SRT** (#200) format coverage.

### Changed
- Frontend: Button and Badge usage consolidated across every tab (#234), phone-sized responsive layout reworked (#235), and the remaining UI primitives brought in line with the warm-light redesign (#236).
- CI runs a Python 3.11/3.12 matrix; Dependabot PRs are grouped and duplicate CI runs de-duplicated (#530).
- Frame-rate handling: `infer_frame_rate` now fails with a gap summary and tells you to re-run with `--frame-rate` set to the extraction rate, rather than silently inferring a wrong rate (#199, #268).
- Frontend bundle size reduced and the ineffective dynamic-import warning resolved (#202).
- Documentation restructured: README, `docs/ARCHITECTURE.md`, and `docs/USER-MANUAL.md` refreshed for accurate counts and current feature coverage (#280, #508).

### Fixed

#### Georeferencing & geometry
- **Georeferencing was never actually computed** — a placeholder identity transform was stored and reported as a real geo-transform. Now solved as a true COLMAP→UTM similarity transform (Umeyama) (#496).
- Coverage area was computed in square degrees but stored as `covered_area_m2` (#309).
- Footprints ignored gimbal pitch, treating every shot as nadir (#310); `GPSAltitudeRef` was ignored on JPEG import (#188); footprints were skipped for valid zero-valued coordinates (#190) and were not recomputed after flight-log GPS sync (#189).
- Lawnmower lane spacing lacked a `cos(latitude)` term — lanes were ~29% too tight at 45°N (#311). Mission-plan `total_distance_m` omitted inter-lane transit legs (#313).
- `run_coverage` never produced `overlap_geojson` despite full downstream plumbing (#312).
- Splat-viewer raycasting used a fixed Y=0 ground plane, misplacing annotations (#273); annotation and measurement tools were fully disabled whenever the UTM zone was unknown (#272).

#### Reconstruction pipeline
- Reconstruction cancel was broken end-to-end (#262): the tab called no real endpoint (#263), no dedicated cancel endpoint existed as distinct from delete (#264), artifacts were deleted while the pipeline thread was still running (#265), and the COLMAP-phase kill machinery was never wired up, making cancel a no-op during the longest phase (#505).
- The COLMAP workspace was keyed by session ID and never cleared between runs, leaking state across reconstructions (#318); `_run_colmap` hardcoded `sparse/0` and ignored disconnected sub-models (#319); `_count_registered_images` miscounted images with zero 2D points (#317).
- The SSE status stream held a DB connection per client for the entire reconstruction (#320).
- Semantic Splats: the ADE20K lookup table was keyed to the wrong class ids and CUDA loading crashed on an invalid `torch_dtype` (#498).
- One transient poll error failed a remote reconstruction job and orphaned the remote compute (#501).
- Job queue: claim was non-atomic and the startup stale-reaper was unsafe with multiple workers; a restart orphaned in-flight remote jobs (#502).
- `Reconstruction.duration_s` was a dead column, now populated (#275).

#### Import & CLI
- A single malformed EXIF GPS rational (zero denominator) aborted an entire session import (#506).
- The import modal polled forever when the backend restarted mid-import (#507); server-side import errors are now surfaced with detail (#197).
- Elevation export allocated an unbounded raster for small `resolution_m` values and OOM'd the server (#499).
- `collect_frames` sorted by filename text, breaking gap detection and frame-rate inference (#268); `.jpeg`/`.JPG` frames were rejected (#198).
- `read_video_start` silently dropped `creation_time` values without a trailing `Z`, skipping every EXIF timestamp (#270).
- The exiftool args file was written without UTF-8, crashing on non-ASCII frame paths on Windows (#503), and dash-prefixed path lines were not guarded (#276).

#### Data integrity & UI
- SQLite foreign keys were never enabled, so `passive_deletes` orphaned `session_frame_selections` rows (#267). Duplicate column shims between migrations 0001 and 0002 were consolidated (#277).
- Export tab: the Coverage row was hardcoded to `N/A` (#279); a stale WebODM export result persisted after switching sessions (#316).
- The Map tab's "Run coverage analysis" button was dead — wrong method, missing parameter, swallowed error (#497).
- Flythrough recording was never torn down on unmount or reconstruction switch (#314); the Leaflet map never re-fit bounds when switching sessions (#315).
- Storage by-session drill-down was a stubbed API field (#307); the storage summary cache was not invalidated when files changed (#284).
- `ErrorBoundary` gained a reset/retry path (#283); the `window.setSession` dev helper is gated out of production bundles (#278).
- Thumbnail URLs were invalid when `processed_dir` was absolute (#201); FastAPI error details now render cleanly in the frontend API client (#203); WebODM exports honor the configured `exports_dir` (#195).
- The test suite is portable across timezones and on Windows (#274).

#### Found by the pre-release verification walkthrough

An end-to-end pass against real DJI footage on real hardware, before tagging. Each
of these was a path no test exercised.

- **Every COLMAP reconstruction failed at 40%.** The `model_converter` step targeted `sparse/` while COLMAP's mapper writes into a numbered sub-model directory (`sparse/0`), so the run aborted with "rigs, cameras, frames, images, points3D files do not exist" and the queue retried into the same failure. Nothing downstream could run: no registered-image count, no geo-transform, no splat training, no exports (#541). The same commit fixes `_pick_best_submodel` returning the largest sub-model only when it was also the lowest-numbered.
- **Both CLIs failed on Windows.** `dvg-pipeline` crashed with an unhandled traceback on *every* valid job spec whenever stdout was redirected — it prints `→`, which the ANSI code page cannot encode. Separately, `drone-video-geotagger` could not geotag at all into a path containing non-ASCII characters: the audit CSV, the exiftool argfile path, and the final `print()` each assumed the platform default encoding (#540, completing #503).
- **Footprints were ~3.9× oversized on every video-derived session.** `Image.altitude_m` held height-above-ground from DJI XMP but height-above-sea-level from EXIF. The geotagger now writes `XMP-drone-dji:RelativeAltitude` alongside `GPSAltitude`, so video frames match camera stills. Coverage area, coverage %, gap polygons, and gap-derived re-fly plans all consumed the wrong value (#542, reopening #85).
- **Timestamps lost their UTC offset.** `Column(DateTime)` dropped the tzinfo written by `datetime.now(timezone.utc)`, so the API served bare timestamps that clients parsed as local time — the Jobs tab showed a negative elapsed counter. A `UtcDateTime` column type now re-attaches UTC on read; the on-disk format is unchanged (#542).
- **Semantic Splats was unreachable from the UI.** `pynvml` was undeclared in every extra, so `gpu_available` was false on all installs and gated the three GPU workflows — and the Splat Viewer disables "Compute semantic labels" from that flag. GPU capability now derives from `torch.cuda.is_available()`; pynvml is declared and kept for its actual job, live utilisation and VRAM telemetry (#544).
- The GPU setup guide's `NVCC_APPEND_FLAGS` instruction had no effect — neither gsplat nor torch reads that variable — so readers hit the CUDA 13.x `C1189` error the docs claimed to prevent. Corrected with the flags that must be patched into gsplat directly, and the toolkit version that links against MSVC 14.44 (#543).

### Security
- Closed an unauthenticated file read/write chain in session restore (#535).
- `POST /sessions/restore` rglob-walked the entire data root on every call — a threadpool denial of service (#500).
- The reproducibility-manifest endpoint could probe and hash arbitrary files (#269).
- Auth hardening: lockout on repeated PIN/share unlock attempts, and LAN bind is now coupled to auth being enabled (#504).
- Settings storage-path guards were bypassable with POSIX-style roots on Windows (#266) and did not cover unsafe filesystem locations generally (#194).
- Upload size limits are enforced before reading flight logs (#192) and SRT files (#193) into memory.
- Coverage-gaps caching hygiene: cache rooted under `exports_dir`, private import removed, commit guarded (#271).

## [1.0.0] — 2026-06-14

First stable release: a complete drone video → gaussian-splat pipeline. The headline of the 1.0 cycle was replacing a non-functional gsplat hook with a real in-process trainer, validated end-to-end on GPU hardware (PSNR 27.5 / SSIM 0.79 on a full-preset run).

### Added
- **CLI geotagger** (`drone-video-geotagger`): extracts DJI SRT telemetry from MP4 with ffmpeg, interpolates per-frame GPS positions, writes EXIF via ExifTool, produces an audit CSV. WSL-aware path handling.
- **FastAPI backend**: session import with quality scoring (sharpness/brightness), DJI XMP parsing (relative altitude, yaw, gimbal pitch), ground-footprint geometry (UTM/Shapely), coverage analysis, lawnmower mission planning with KML/GPX export, flight-log sync, session log, storage management, and system resource reporting — 77 endpoints across 19 routers, self-documented at `/docs`.
- **Reconstruction pipeline**: COLMAP SfM orchestration (quick/full presets, target-area crop, manual frame selection), GPS geo-registration (COLMAP↔UTM similarity transform), per-frame reprojection-error reporting, background job management with progress/cancel.
- **React frontend** (13 tabs): Overview, Map, GPS Sync, Review, Plan, Export, Session Log, Reconstruct, Jobs, Storage, Splat Viewer (3D canvas, PSNR/SSIM sparklines, coverage-gap heatmap, GPS annotations, distance/area measurement, ortho/3D split view, flythrough recording), Compare (voxel change detection between flights), and Settings.
- **Exports**: WebODM georeferencing CSV-only zip, GeoJSON, LAS 1.4 point cloud with UTM CRS, optional SuGaR mesh (GLB/OBJ/MTL with geo-reference sidecar), browser-recorded or server-rendered flythrough video.
- **Documentation suite**: a [user manual](docs/USER-MANUAL.md), end-to-end [workflow tutorial](docs/WORKFLOW.md), [install guide](docs/INSTALL.md), [GPU setup](docs/SETUP.md), [troubleshooting](docs/TROUBLESHOOTING.md), and [architecture overview](docs/ARCHITECTURE.md).

### Added (real reconstruction — the 1.0 headline)
- **In-process gaussian-splat trainer** on `gsplat.rasterization`, replacing the phantom `gsplat.train` API that made splat training impossible. Sparse-cloud initialization, per-attribute Adam, `DefaultStrategy` densification with a VRAM-aware max-gaussian cap, pure-torch SSIM loss, SH-degree warmup, and INRIA-layout PLY export. New stdlib+numpy modules `colmap_io` (sparse-model loader) and `ply_io` (3DGS PLY read/write/prune) underpin it; none of torch/gsplat are required to import the backend.
- **GPU thumbnail and server-side flythrough renderers** (best-effort; browser recording remains the primary flythrough path).
- **Backend startup preflight**: a missing COLMAP binary logs a warning at launch, and `/system/resources` reports `colmap_available` / `gsplat_available`.
- **GPU install guide** ([docs/SETUP.md](docs/SETUP.md)) verified on Windows / CUDA 13.2 / RTX 3050 Ti, including the torch/gsplat version pins and build workarounds.

### Changed
- Version bumped to 1.0.0 across the package, API, and frontend; classifier set to Production/Stable.
- The `reconstruction` extra no longer pins gsplat (no resolvable CUDA wheel exists); GPU training is a documented manual install.
- CLI frame index is now read from the **last** number in a filename, so prefixed names like `DJI_0081_frame_42.jpg` time correctly.
- CI runs a Python 3.11/3.12 matrix plus a frontend lint/test/build job.

### Removed
- Broken legacy Docker Compose files (`docker-compose.yml` referenced Dockerfiles that never existed). A supported single-container Dockerfile was added after 1.0 and is covered by CI build smoke.

### Fixed
- Mid-training cancellation now marks the job failed instead of mislabeling it a successful `colmap_only` completion.
- All `datetime.utcnow()` deprecation warnings (Python 3.12+) eliminated.
- Splat viewer no longer hangs on load where `SharedArrayBuffer` is unavailable.
- `dev.sh` / `dev.bat` repaired for the pyproject-extras layout.

### Fixed (1.0 hardening, from the 2026-06-05 real-data walkthrough)
- Footprints were sized from absolute (ASL) altitude instead of height above ground, inflating them ~4×; DJI XMP `RelativeAltitude` is now used (#98).
- Footprints ignored drone heading; yaw is now read from DJI XMP and applied (#98).
- Image import double-counted every file on case-insensitive filesystems (#101).
- Import progress polling stopped permanently when the first poll returned `pending` (#94).
- Import modal asked for an absolute path the backend (correctly) rejects; it now asks for a path relative to `imports/` (#95).
- Session Log rendered "Invalid Date" (#96).
- Plan exports landed in `backend/exports/` instead of the configured `./exports` (#97).
- Export tab layout was right-shifted (#102); Storage "Data" category measured the entire data directory instead of the database and config (#100).
- Reconstruction jobs crashed outright when gsplat was absent; they now complete with the COLMAP sparse cloud (`colmap_only`) and clear guidance (#99). *(With gsplat installed, real splat training now runs — see "real reconstruction" above.)*
- CodeQL path-injection findings hardened across import, export, and storage endpoints.

### Security
- All external tools (ffmpeg, exiftool, COLMAP) invoked as argv lists — no shell.
- Import/export/storage paths validated against traversal; imports constrained under `imports/`.
