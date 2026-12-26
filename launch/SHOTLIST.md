# Replay launch film — shot list and capture guide

Two capture jobs: the founder records talking head, and the editor uses the real Replay capture
and a few clean product pickups. All picture lands inside the fixed 16:9 stage of the 4:3
editorial page described in [EDIT.md](EDIT.md) §2.

## 1. Founder recording

### Setup checklist

- [ ] Camera A: frontal medium close-up, lens at eye height, founder center-right, looking into
      the lens. Head-and-shoulders with a little room below the collarbone. 4K if available, 24
      or 30 fps, 50 mm at f/2.8–f/4. Lock exposure and white balance. Shoot 16:9; the stage is
      16:9 too (1840×1035 inside the 1920×1440 master).
- [ ] Camera B: second angle, three-quarter turn, same room. This is the angle for Beat 5 and
      Beat 13. If there is only one camera, shoot Camera A twice from two positions.
- [ ] Clean plate: 10 seconds of the empty room from both camera positions, same lighting and
      focus. Needed for the giant coral `PROOF.` behind the founder in Beat 12.
- [ ] Background: warm, real, textured. The reference uses a warm vertical wood-slat wall; a
      wood or slat wall, shelves, a plant or a doorway with depth all work. Nothing with
      readable text or a bright window directly behind the head. Light the background
      separately if possible so it has a little separation.
- [ ] Lighting: warm key at roughly 45 degrees, soft fill on the opposite side, a subtle
      practical or rim behind. Avoid green screen, ring-light donut reflections and overhead
      bare bulbs.
- [ ] Wardrobe: one solid dark tee or crewneck (charcoal, black, olive or ink), no fine stripes,
      no loud logos or text (readable shirt text is a distraction; keep it plain), no watch that
      catches the key light. Same outfit for all takes.
- [ ] Audio: lav or cardioid mic close to the chest, 48 kHz, 24-bit if possible. Quiet room,
      HVAC and fans off, phone in airplane mode, computer notifications off, blinds and soft
      furnishings to kill echo. Record a separate audio track if the camera allows it.
- [ ] Slate: clap once, hand visible in frame, before each clip. Then two seconds of silence.
- [ ] Recording: each spoken line is its own clip, two to three takes. Record the full block once
      continuously as a safety take. One second of silence before and after every line. Look at
      the lens, not the monitor.
- [ ] Composition: founder slightly right of center on Camera A, leaving lower-left inside the
      stage clear for captions. On Camera B, founder slightly left of center, right half clear
      for the wordmark in Beat 5 and type in Beat 13. Keep head and hands comfortably inside a
      16:9 crop; the page margins and timeline sit outside the recorded frame.

### File naming and delivery

Drop originals in `launch/footage/` using this pattern. Do not send compressed chat copies.

```
A_b01_intro_take1.mov
A_b01_intro_take2.mov
A_b02_code_speed_take1.mov
...
B_b05_turn_take1.mov
B_b13_cta_take1.mov
PLATE_A_clean.mov
PLATE_B_clean.mov
AUDIO_full_read.wav         (optional separate audio)
```

`A` is the frontal camera, `B` is the second angle, `bNN` is the beat number from
[SCRIPT.md](SCRIPT.md). Include the full safety take as `A_FULL_READ_take1.mov`.

### Recording order — matches the four timeline chapters

1. **Hook, Beats 1–3** on Camera A.
2. **Problem/Solution:** Beat 4 on Camera A, **Beat 5 on Camera B**, Beat 6 on Camera A.
3. **Features/Examples, Beats 7–11** on Camera A. These are mostly covered by product footage,
   so energy matters more than a perfect frame; the editor can always cut back to the face.
4. **Outro:** Beat 12 on Camera A, slower and warm; **Beat 13 on Camera B**.
5. **Clean plates** for both angles after the founder leaves the frame.

### Performance notes for the founder

- Read the lines as if explaining to one smart developer across a table, not announcing to a
  stadium. The register is cozy, direct and precise.
- Open warm. "Hey, I'm Roshan. We're building Replay." is a real hello, not a performer's cold
  open. Smile on "Replay."
- Land the last consonant of each line. Especially "Roshan," "Replay," "test," "works," "hand,"
  "browser," "scripts," "video," "caught," "verifies," "model," "QA," "open source," "today."
- Leave a real beat after "We're building Replay," after "faster than we can test it," after
  "actually works," after "by hand," after "That's what Replay is for," after "real browser,"
  after "No hand-written test scripts," after "video," after "caught," after "Bring your own
  model," and after "your own QA." Those pauses are where the graphics and timeline land.
- "Replay" is the product name and the emotional turn. Say it like a name, not a feature.
- "Target" is the product noun in Beat 6. Say it plainly, like "branch" and "browser," not like
  a buzzword.
- Beat 10 has two short sentences. Keep it practical and calm.
- Beat 12 is the honest, warm close: "This is our first version — rough edges and all" is said
  with a small, self-aware smile, not an apology. Then mean the commitment: "best verification
  for your code" and "your own QA" are the lines to slow down on.
- Beat 13 is clear and inviting: "MIT open source" is crisp, and "today" is the button.
- No upward inflection at the ends of sentences. Smile only where the script says so.

## 2. Editor product capture

The primary product source is the real launched-flow capture on disk:

| Asset | Path | Use |
| --- | --- | --- |
| Raw flow recording | `launch/footage/replay-launch-flow-raw.mov` | Primary source for Beats 4, 6–10 |
| Edit markers | `launch/footage/replay-launch-flow-markers.json` | Exact sync points in the raw recording |
| Recording notes | `launch/footage/replay-launch-flow-notes.md` | Specs, flow summary, beat suggestions |
| Key stills | `launch/footage/replay-launch-flow-stills/` | Thumbnails, B-roll pulls, review |
| Contact sheet | `launch/footage/replay-launch-flow-contact-sheet.jpg` | Quick visual index |

Raw specs: 2560×1440, 59.86 fps average (target 60 fps), 6 min 18 s, H.264 `.mov`, silent; Edge
at 150% zoom in light mode after a command-palette theme switch; Ghostty with JetBrains Mono 22
in the Replay ink palette; a real Swift cursor overlay with a pink click pulse recorded across
terminal and browser. Scale and crop to the 1840×1035 stage (same 16:9); the light-mode UI is
sharp enough to punch in for labels. The stage itself is the only frame — no nested browser
window chrome inside it.

### Fresh pickups (only where a clean full-res crop helps)

If a raw crop is too soft or too fast to read, re-capture that view from the running app. Use
the real sessions below; never stage a finding, log line, verdict or timestamp.

- Viewport: 1440×900 CSS pixels at 2× device scale, recorded at 60 fps, light-mode Replay UI;
  crop to the 16:9 stage and punch in where needed.
- Clean browser profile: no extensions, bookmarks bar hidden, notifications off, OS Do Not
  Disturb on, one tab. Record the app viewport only.
- Mouse: move at a steady, readable speed; pause 250 ms before a click, hold the click 150 ms,
  pause 400–600 ms after the state changes. Park the cursor away from labels after clicking.
- Check `http://127.0.0.1:4174/api/health` before capture. Confirm `modelConfigured: true`,
  Chromium installed, and the Linkding target healthy at `http://127.0.0.1:50700/`.

### Real sessions and artifacts

The real run is group `g-c66s-a7cf58b335ed`: one prompt (`End to end test the application`)
started four directions in the light-mode Replay UI. All four completed with `Failed` verdicts
because the branch really is broken: `new()` in `bookmarks/views/bookmarks.py` never calls
`form.save()`, so bookmark creation redirects as if it succeeded but saves nothing.

| Asset | Path or URL | Use |
| --- | --- | --- |
| Compare group | `http://127.0.0.1:4174/compare/g-c66s-a7cf58b335ed` | Beat 9 |
| Primary flows session | `/sessions/s-c66s-93bcd8e90e1f` | Beats 8, 10 |
| Edge cases session | `/sessions/s-c66w-6e333e5327f4` | Beat 8 console/network exhibits |
| Navigation and stubs session | `/sessions/s-c66w-3de0de611e07` | Beat 9 card |
| State and reliability session | `/sessions/s-c66w-7699f7b22a16` | Beat 9 card |
| Real agent browser video | `data/web-sessions/s-c66s-93bcd8e90e1f/artifacts/video.webm` | Beat 4, Beat 8 `VIDEO` |
| Step screenshots | `data/web-sessions/s-c66s-93bcd8e90e1f/artifacts/steps/0000.png`–`0012.png` | Beat 8 `SCREENSHOT`, Beat 6/8 previews |
| Playwright trace | `data/web-sessions/s-c66s-93bcd8e90e1f/artifacts/trace.zip` | Beat 8 `TRACE` |
| Session metadata | `data/web-sessions/s-c66s-93bcd8e90e1f/session.json` | Real finding title, steps, expected/actual |
| Console + network events | Edge cases `events.jsonl` / Logs tab: four console errors and four network rows, `422` on `/bookmarks/new` | Beat 8 `CONSOLE` and `NETWORK` |
| Fix loop terminal | Raw recording `311.6–376.9 s` | Beat 10 |
| Target setup terminal | Raw recording `18.3–65.3 s` | Beat 6 |

Session facts the graphics can quote:

| Direction | Verdict | Steps | Findings | Notable finding |
| --- | --- | --- | --- | --- |
| Primary flows | Failed | 12 | 1 | `Bookmark creation fails to save — form.save() removed from new() view` (blocker) |
| Edge cases | Failed | 38 | 5 | Web UI, auto-close, and full-metadata creation do not persist; two control notes pass |
| Navigation and stubs | Failed | 39 | 5 | Web form and bookmarklet fail; REST API and edit flow work as controls |
| State and reliability | Failed | 32 | 3 | Auto-close silently fails; validation path itself still works |

The Primary flows finding's expected/actual text is the source for the Beat 8 callout. The
finding's own testing proves both the `Save` and `Save and close` paths redirect without saving.

### Clip list

Use the raw markers first; capture the pickups only if needed for a cleaner 4K crop. Target
durations are source lengths before speed ramps.

| Clip | Source / state | Action | Target | Beat |
| --- | --- | --- | --- | --- |
| `R01_setup_terminal` | Raw `18.3–65.3 s` | Keep prompt typing and final target output showing `http://127.0.0.1:50700` healthy. Speed-ramp the wait. | 2–3 s cut | 6 |
| `R02_ui_start` | Raw `73.1–88.4 s` | Light-mode switch, typed instruction `End to end test the application`, cursor on **Start agent**, click. | 3–4 s | 7 |
| `R03_live_run` | Raw `88.4–253.7 s` | Four directions fill steps, screenshots flip, cards land `Failed`; speed-ramp the wait. | 3–4 s | 7 |
| `R04_compare` | Raw `253.7–258.9 s` | Compare grid reveal; supplement with `P06`. | 2 s | 9 |
| `R05_session` | Raw `258.9–304.3 s` | Recorded video playing, finding expanded, branch verification, diff, timeline. | 4–5 s | 8 |
| `R06_fix_loop` | Raw `311.6–376.9 s` | Fix prompt, edit to `bookmarks/views/bookmarks.py`, target rebuild, verification, `Fixed and verified.` | 4–5 s | 10 |
| `P01_finding` | `/sessions/s-c66s-93bcd8e90e1f` | Expand the blocker finding; show title, steps, expected, actual. | 5 s | 8 |
| `P02_screenshot` | Primary flows `steps/0011.png` | Open the real step screenshot with the empty bookmark list in the lightbox. | 3 s | 8 |
| `P03_logs` | `/sessions/s-c66w-6e333e5327f4` → Logs | Show real console error and network row for `422` on `/bookmarks/new`; hover one of each. | 4 s | 8 |
| `P04_trace` | Primary flows `trace.zip` or Trace tab | Show trace timeline with a real step screenshot. | 3 s | 8 |
| `P05_video` | Primary flows `video.webm` | Play the real 53.24 s browser recording over the failed bookmark save. | 4 s | 4, 8 |
| `P06_compare` | `/compare/g-c66s-a7cf58b335ed` | Scroll slowly from top to show all four `Failed` cards and finding chips; hover `Open replay`. | 6 s | 9 |
| `P07_providers_model` | `/settings/providers` then `/` model picker | Show supported providers and open the model picker for `Bring your own model`. | 2 s | 11 |
| `P08_target_app` | Real target at `http://127.0.0.1:50700` | One clean pass over the real Linkding app after login. | 3 s | 6 |

For `P03` and `P04`, use only real rows from the recorded sessions. Never type a synthetic log
line into the UI. If a real exhibit cannot be captured cleanly, use another real row from the
same session.

### Terminal styling for Beat 10

Use the raw Ghostty capture from the recording (`311.6–376.9 s`) inside the ink stage: deep ink
background `#111110`, JetBrains Mono 22, real opencode output. Crop/punch in on the edit line
and the final `Fixed and verified.` report. Do not re-enact the fix with mock output: the
Linkding branch was returned to its intentional bug state after recording, so the recorded
terminal is the proof.

## 3. Motion graphics inventory

These are built in the edit, not recorded. All type and shapes are vector-sharp at 1920×1440;
the stage contents are composed at 1840×1035 (16:9). Geometry, timings and easing are in
[EDIT.md](EDIT.md) §2 and §5.

| # | Graphic | Beat | Notes |
| --- | --- | --- | --- |
| G1 | Editorial page, stage and coral crop marks | All | Warm-white `#FEFDFB` 1920×1440 page; rounded 1840×1035 stage at x=40, y=32; coral `#D5482B` corner brackets 12 px outside; bottom page fade |
| G2 | Chapter timeline footer | All | Ruler ticks, tabular timecodes, four time-proportional cards `Hook`, `Problem/Solution`, `Features/Examples`, `Outro`, coral playhead, rotating spinner → hand-drawn check icons |
| G3 | Warm paper grid ground | 2, 3, 4, 6 | Inside stage only: `#FEFDFB` with 32 px `#EFEDE8` grid; no lavender flood |
| G4 | Code vs testing lanes | 2 | Coral fast bar vs ink slow bar; lane labels mono |
| G5 | Unit tests → browser gap diagram | 3 | `UNIT TESTS` card with three ink checks; hairline to browser outline with cursor ring; coral bracket; `DOES THE APP ACTUALLY WORK?` |
| G6 | Enterprise / local dev bottleneck gate | 4 | Two warm-white cards `ENTERPRISE` and `LOCAL DEV`, hairlines into one ink `RUN + TEST BY HAND` gate with branch chips |
| G7 | Real footage manual chips | 4 | Full-bleed Primary flows footage inside stage; warm-white numbered chips 1–5 with coral numerals; coral boxed `BY HAND` stamp |
| G8 | Replay wordmark lockup | 1, 5 | Real mark + wordmark; subtle in Beat 1, full lockup in Beat 5; original brand colors |
| G9 | Branch → target diagram | 6 | Warm-white branch card, `TARGET` frame with coral label, stack chips `web · Django`, `proxy · nginx`, `sqlite volume`, URL pill |
| G10 | Contrast card | 7 | Ink `#111110` stage ground, struck `test_bookmark_create.py` with coral strike, branch + browser cards, huge type |
| G11 | Evidence callout tags | 8 | `FINDING`, `SCREENSHOT`, `CONSOLE`, `NETWORK`, `TRACE`, `VIDEO`; warm-white mono tags, coral index |
| G12 | Kinetic captions + intro lower third | All | Word-by-word captions inside stage safe area; arriving word coral, settles ink/paper; lower third `ROSHAN · FOUNDER, REPLAY` with 2 px coral rule |
| G13 | Fix-loop tags and BYOM chips | 10, 11 | `SAME CODING AGENT`, `FIX → REBUILD → VERIFY`, `BRING YOUR OWN MODEL`, `APP + CODING AGENT`; warm-white chips, coral accents |
| G14 | `PROOF.` depth composite | 12 | Giant coral `PROOF.` behind founder at 92% opacity, masked by clean plate; fallback right-half coral `EVERY CHANGE / GETS ITS OWN / QA.` |
| G15 | End card | 13 | Ink stage with mark, wordmark, coral bracket, typed URL, `PROOF, NOT PROMISES.` in soft coral; page/timeline persist with all checks |

## 4. Assets already in the repository

| Asset | Path | Notes |
| --- | --- | --- |
| Replay mark | `web/src/assets/replay-mark.svg` | Three offset triangles: indigo `#4338CA`, violet `#8B5CF6`, pink `#F0ABFC`; brand colors used in the logo only |
| Replay logo, dark | `web/src/assets/replay-logo-dark.svg` | Mark + `replay` wordmark, for ink grounds |
| Replay logo, light | `web/src/assets/replay-logo-light.svg` | For paper grounds |
| Geist variable font | `node_modules/@fontsource-variable/geist` | Chapter labels, timecodes, captions, wordmark and UI type |
| UI colour tokens | `web/src/styles.css` | Product UI tokens only; editorial palette lives in [EDIT.md](EDIT.md) |

Geist Mono is not bundled in the repo. Use JetBrains Mono from the local toolchain or another
OFL-licensed mono for small mono labels, evidence tags and terminal text; do not introduce a
new runtime dependency for the launch film.

## 5. Footage handoff checklist

- [ ] Founder: all 13 beats, at least two takes each, on Camera A; Beats 5 and 13 on Camera B.
- [ ] Clean plates for Camera A and Camera B (used for coral `PROOF.` in Beat 12).
- [ ] Sync clap at the head of each clip.
- [ ] Filenames follow the convention above.
- [ ] Product source is the real raw capture and the group `g-c66s-a7cf58b335ed` sessions.
- [ ] Fresh pickups `P01`–`P08` captured at 1440×900 CSS / 2× / 60 fps in light mode if needed,
      then cropped to the 16:9 stage.
- [ ] Real session artifacts referenced: video, trace, step screenshots, `session.json`, logs.
- [ ] First name spelling/pronunciation ("Roshan") and optional credential line confirmed.
- [ ] Final URL and MIT open-source status confirmed.
- [ ] Timeline chapter labels, times and the 4:3 editorial master approved against the reference.
