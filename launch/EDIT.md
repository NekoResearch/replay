# Replay launch film — editorial edit, motion and delivery

This is the working edit plan for a 65.0 s master. It follows the reference style: a warm-white
editorial page, one rounded 16:9 video stage framed by coral crop marks, and a persistent
chapter timeline underneath with Hook, Problem/Solution, Features/Examples and Outro cards.
All timecodes are in seconds from the first frame of the master. The cut is built to the
founder's voice first; the timings in [SCRIPT.md](SCRIPT.md) are targets, and every visual cue
follows the spoken word, not a stopwatch.

## 1. Project settings

| Setting | Value |
| --- | --- |
| Master timeline | 1920×1440, 4:3, square pixels, 24.000 fps, 1560 frames, 65.000 s |
| Stage | 1840×1035, 16:9, at x=40, y=32 inside the 1920×1440 page |
| Colour | Rec.709 SDR, legal range video, gamma 2.4; no HDR pass in V1 |
| Audio | 48 kHz, 24-bit internal, stereo master |
| Primary deliverable | `replay-launch-65s-4x3.mp4`, 1920×1440, H.264 High yuv420p, VBR 2-pass around 16 Mbps, AAC-LC 320 kbps, faststart |
| Optional deliverable | `replay-launch-65s-16x9.mp4`, 1920×1080 adapted layout (stage + compact footer), not a crop |
| Cover | `replay-launch-thumbnail.jpg`, 1440×1080, frame from Beat 12, the intro or the end card |
| Product source | Real raw capture `launch/footage/replay-launch-flow-raw.mov` plus fresh pickups only where needed |

If the founder shoots 30 fps and the editor prefers 30 fps, conform everything to 30.000 fps
and 1950 frames. Do not mix frame rates on one timeline. The raw screen capture is 59.86 fps
average; conform it to the master frame rate with frame blending or resampling, never time
stretch the audio to compensate.

The 4:3 master matches the reference canvas: white page, 16:9 screen inside it, timeline
underneath. The 16:9 version is a separate re-layout for YouTube-style delivery; never stretch
or crop the 4:3 composition to make it.

## 2. Editorial canvas — the reference layout

### 2.1 Geometry

| Element | Position / size | Spec |
| --- | --- | --- |
| Page canvas | 0, 0, 1920×1440 | Warm white `#FEFDFB`; never full-bleed video |
| Video stage | x=40, y=32, 1840×1035 | 16:9, radius 18 px, overflow hidden, 1 px border `#E5E2DC`; all picture lives here |
| Crop marks | 12 px outside the four stage corners | Four coral L-brackets, `#D5482B`, 2 px stroke, 30 px arms; the reference's signature frame |
| Timeline band | x=40, y=1148–1392 | Timecodes, ruler and chapter cards sit on the page below the stage |
| Timecode labels | Above the ruler, baseline y≈1180 | `0:00:00`, `0:12:07`, `0:25:17`, `0:45:10`, right-aligned `1:05:00`; Geist 500, 24 px, tabular digits, ink `#2B2B29` |
| Ruler | x=40–1880, baseline y=1198 | 1 px line `#E3E1DC`; minor ticks every 24 px (8 px tall), major every 120 px (16 px tall), `#CFCDC7` |
| Chapter cards | y=1238, height 148, 12 px gaps | Time-proportional widths inside x=40–1880; background `#F3F3F1`, radius 4 px |
| Chapter icon | 24 px inset from card top-left | 26 px; 8-spoke spinner while active, hand-drawn check when complete, empty while upcoming |
| Chapter label | 24 px inset from card bottom-left | Geist 500, 30 px, ink `#2A2A28`, tracking −0.01 em; labels `Hook`, `Problem/Solution`, `Features/Examples`, `Outro` |
| Playhead | `x = 40 + 1840 × (t / 65)` | 2 px coral vertical line `#D5482B` from y=1140 to 1392, with a tiny downward triangle (12×9 px) at the top |
| Bottom fade | y=1368–1440 | Linear fade from transparent to `#111110` over the page bottom; labels stay above the fade |

Reference proportions: the stage owns ~97% of page width and ~72% of page height, with the
timeline breathing in the white band beneath. Keep those proportions exact; never shrink the
stage to make room for captions or the timeline.

### 2.2 Chapters on the timeline

| Chapter | Span | Beats | Timecode at card start | Card width |
| --- | --- | --- | --- | --- |
| Hook | 0:00.0–0:12.3 | 1–3 | `0:00:00` | 341 px |
| Problem/Solution | 0:12.3–0:25.7 | 4–6 | `0:12:07` | 372 px |
| Features/Examples | 0:25.7–0:45.4 | 7–11 | `0:25:17` | 547 px |
| Outro | 0:45.4–1:05.0 | 12–13 + end card | `0:45:10` | 544 px |

Card widths are the chapter durations divided by 65.0 s across the 1804 px usable width after
three 12 px gaps. The playhead crosses a card edge at each chapter boundary, so the timeline is
truthful: Hook ends at 0:12.3, Problem/Solution at 0:25.7, Features/Examples at 0:45.4, and
Outro runs through the end card to 1:05.0.

## 3. What happens inside the stage

The page, crop marks and timeline never change across beats. Only the 1840×1035 stage cuts or
moves. All full-frame looks from the earlier plan now live inside this stage.

| Section | Stage fill | Notes |
| --- | --- | --- |
| Beat 1 Intro | Founder A full-bleed | Warm room; subtle lower third and wordmark inside stage; page/timeline visible from frame 1 |
| Beat 2 Code is moving faster | Warm paper grid | Two lanes G4 written in ink and coral, no lavender flood |
| Beat 3 Unit tests | Warm paper grid | Unit-test card → browser outline G5 |
| Beat 4 Bottleneck | Warm paper grid → real browser footage | Diagram G6 cuts to real Primary flows footage at 0:14.5 |
| Beat 5 Turn and name | Founder B full-bleed | Hard cut at 0:17.6; wordmark reveals; no triangle wipe |
| Beat 6 A target for every branch | Warm paper grid → real target capture | Diagram G9 cuts to raw target terminal/app about 0:23.4 |
| Beat 7 Real run and no test scripts | Light-mode Replay UI → ink contrast card | UI at 0:25.7; ink card at 0:29.2 |
| Beat 8 Evidence | Light-mode Replay session UI | Real finding, screenshot, console, network, trace, video exhibits |
| Beat 9 Compare | Light-mode Replay compare UI | Real 2×2 `Failed` cards |
| Beat 10 Fix loop | Ink terminal fill | Real Ghostty/opencode capture, cropped and punched in |
| Beat 11 Bring your own model | Light-mode providers/model UI | Quick provider rows + model picker |
| Beat 12 First version and proof | Founder A full-bleed + `PROOF.` composite | Giant coral `PROOF.` behind the silhouette; clean plate |
| Beat 13 CTA | Founder B full-bleed + type | Kinetic type in the left third; coral URL pill |
| End card | Ink stage | Mark, wordmark, URL, `PROOF, NOT PROMISES.`; page and timeline persist |

### Product footage treatment

- No nested browser chrome or rounded window inside the stage. The stage is the frame; the real
  light-mode Replay UI and terminal captures fill it edge to edge, with crop and punch-in only.
- The raw recording is 2560×1440 (same 16:9 as the stage). Scale to fill 1840×1035, crop to the
  app viewport, and punch in 1.15–1.30× for dense moments (compare grid, logs, trace). Keep the
  real Swift cursor overlay and its pink click pulse intact from the raw capture.
- For fresh pickups record at 1440×900 CSS / 2× / 60 fps in light mode, then crop to the stage.
- Keep captions inside the stage safe area: 64 px from the stage edge, bottom 56 px, so they
  never collide with the page crop marks or timeline.
- Speed: speed-ramp the agent waits 2–4× with a visible seam hidden under a cut or cursor move.
  Keep the Start click, verdicts, findings, evidence exhibits, terminal edit line and
  `Fixed and verified.` readable and unramped or only gently ramped. In Beat 4, speed-ramp the
  manual waits enough to fit the five numbered actions. In Beat 7, hold the four direction
  pills when they pop, then ramp the 161 s run.

### Evidence exhibit rhythm (Beat 8, 0:30.8–0:34.9)

Each exhibit is a hard cut inside the same stage; the coral index number and label stay pinned
in the same spot so the eye only tracks the content. Total target is 4.1 s.

| Word / beat | Exhibit | Source | Screen time |
| --- | --- | --- | --- |
| "evidence" | Finding expanded: title, `blocker`, Steps, Expected, Actual | `P01_finding` / raw `287.3 s` | 0.75 s |
| "screenshot" | Real step screenshot `steps/0011.png` (empty bookmarks list) in the image lightbox | `P02_screenshot` | 0.65 s |
| "console" | Edge cases Logs tab, real console error `422` on `/bookmarks/new` highlighted | `P03_logs` | 0.65 s |
| "network" | Same Logs tab, real network row `422` on `/bookmarks/new` highlighted | `P03_logs` | 0.65 s |
| "trace" | Primary flows trace timeline with a real step screenshot | `P04_trace` | 0.65 s |
| "video" | Primary flows recorded browser video playing the failed save | `P05_video` | 0.75 s |

If the read is faster or slower, time-scale every exhibit to the word onsets and keep the
order. Every frame is real Replay output from group `g-c66s-a7cf58b335ed`; no synthesized UI,
rows or counts.

## 4. Cut and transition map

All stage changes are hard cuts. There are no triangle wipes, zoom transitions, glitch effects,
VHS noise, light leaks or spinning 3D logos. The editorial page, crop marks and timeline remain
locked; the only continuous motion is the playhead and the thin line of chapter-state changes.

| Section | In | Out | Stage picture | Cut rule |
| --- | --- | --- | --- | --- |
| 1 Intro | 0:00.0 | 0:03.1 | Founder A | Present from frame 1; timeline reveals under the voice |
| 2 Code is moving faster | 0:03.1 | 0:08.0 | Paper grid G3 + G4 | Hard cut |
| 3 Unit tests | 0:08.0 | 0:12.3 | Paper grid G3 + G5 | Hard cut; chapter change at 0:12.3 |
| 4 Bottleneck | 0:12.3 | 0:17.6 | Paper grid G6 → real browser footage G7 / P05 | Hard cut to real manual flow at 0:14.5 |
| 5 Turn and name | 0:17.6 | 0:20.1 | Founder B + wordmark G8 | Hard cut |
| 6 A target for every branch | 0:20.1 | 0:25.7 | Paper grid G9 → raw target capture R01 / P08 | Hard cut to real target about 0:23.4; chapter change at 0:25.7 |
| 7 Real run and no test scripts | 0:25.7 | 0:30.8 | Replay UI R02 → R03, then ink contrast card G10 at 0:29.2 | Hard cut to card on sentence break |
| 8 Evidence | 0:30.8 | 0:34.9 | Replay UI P01–P05 / R05 | Hard cuts; same stage frame |
| 9 Compare | 0:34.9 | 0:38.7 | Replay UI P06 / R04 | Hard cut |
| 10 Fix loop | 0:38.7 | 0:43.7 | Ink terminal R06 | Hard cut in and out; holds ~5 s |
| 11 Bring your own model | 0:43.7 | 0:45.4 | Replay UI P07 providers/model | Hard cut, quick and rhythmic |
| 12 First version and proof | 0:45.4 | 0:56.5 | Founder A + `PROOF.` composite G14 | Hard cut; chapter change at 0:45.4 |
| 13 CTA | 0:56.5 | 1:01.0 | Founder B + type | Hard cut; Outro completes at 1:01.0 |
| End card | 1:01.0 | 1:05.0 | Ink stage + mark + URL + tagline | Hard cut in stage; page/timeline persist; hold to 1:05.0 |

## 5. Motion system — the reference animations

Everything is calm and editorial: small rises, clean draw-ons, one continuous playhead. No
bounces, no elastic easing, no random rotation. Standard easing is
`cubic-bezier(0.22, 1, 0.36, 1)` for entrances and linear for the playhead and spinner.

### 5.1 Opening reveal (0:00.00–0:00.90)

The founder and the stage are visible on frame 1 so the hello never waits for a logo. The page
and timeline assemble quietly under the first line:

| Time | Element | Animation |
| --- | --- | --- |
| 0:00.00 | Stage and page | Present on frame 1; stage stays motionless |
| 0:00.10–0:00.35 | Four coral crop marks | Arms draw on from each corner over 10 frames; 20 ms stagger, top-left first |
| 0:00.15–0:00.65 | Ruler line | Draws left to right via clip-path over 12 frames; ticks fade/scale from the baseline with 10 ms stagger |
| 0:00.25–0:00.55 | Timecode labels | Rise 6 px and fade in over 8 frames; 50 ms stagger from left to right |
| 0:00.35–0:00.75 | Four chapter cards | Rise 12 px and fade in over 10 frames; 60 ms stagger; labels settle with the card |
| 0:00.60–0:00.75 | Playhead | Drops in at x=40 with the triangle; then moves linearly |
| 0:00.75–0:00.90 | Hook spinner | Fades in and starts rotating while Hook is active |

The reference frame at rest shows all of this settled; if a take feels busy, slow the reveal by
100 ms rather than cutting the header in abruptly.

### 5.2 Chapter states and icons

Each card has three states driven by the master clock:

| State | When | Look |
| --- | --- | --- |
| Upcoming | `t < chapter_start` | Card `#F3F3F1`, label at 55% ink, no icon |
| Active | `chapter_start ≤ t < chapter_end` | Card `#F3F3F1`, label full ink; 26 px 8-spoke spinner rotates 360° per 1.0 s |
| Complete | `t ≥ chapter_end` | Card `#F3F3F1`, label full ink; hand-drawn check mark, stroke drawn over 6 frames |

Chapter boundaries: Hook completes at 0:12.3, Problem/Solution at 0:25.7, Features/Examples at
0:45.4, Outro at 1:01.0 when the end card begins (its card still spans to 1:05.0). On each
boundary the outgoing spinner snaps to a check over 140 ms (no bounce), and the incoming
spinner fades/rotates in over 120 ms. At 1:01.0 all four cards are complete and stay that way
through the end card; the playhead continues to x=1880 at 65.0 s.

The spinner is an 8-spoke radial loader at 26 px with alternating spokes (`#D5482B` on the
active accent spoke, `#2A2A28` others). The check is a single 2 px ink stroke, 28 px wide, with
a slight hand-drawn asymmetry. Do not animate the chapter cards themselves on chapter changes;
only the icons switch, and the playhead moves.

### 5.3 Kinetic captions and in-stage type

The signature TypeSafe-style word-by-word caption stays, now inside the stage:

1. Chop a caption into 2–5 word phrases, never more than two lines.
2. On each spoken onset, the new word rises 10 px and fades in over 5 frames.
3. The arriving word is coral `#D5482B` on light stage grounds, or soft coral `#F08A72` on ink
   grounds; after 3 frames it settles to ink `#1B1B19` or paper `#FEFDFB`.
4. Hold the phrase 10–14 frames after the last word, then exit with a 4-frame fade or replace in
   place. No bouncing, no per-letter animation except the final URL letter on the end card.
5. Captions sit bottom-left inside the stage, 64 px from the stage edge with a 56 px bottom
   safe margin, on a 60% ink scrim only when the background is busy product UI. Never cross the
   stage border or cover the timeline.
6. Captions are the spoken words; diagram labels are separate and may be shorter.

Lower third for Beat 1: inside the stage lower-left, a small warm-white strip (`#FEFDFB` at
92%) with a 2 px coral left rule, mono 22 px uppercase `ROSHAN · FOUNDER, REPLAY` (plus
`PREVIOUSLY [CREDENTIAL]` only if true). It slides up 8 px over 6 frames on "Roshan" and exits
before Beat 2. The wordmark on "Replay" is the real Replay mark plus Geist wordmark, placed in
the left third.

### 5.4 Whiteboard and diagram motion inside the stage

- Ground: warm paper `#FEFDFB` with a 32 px grid of `#EFEDE8`; no lavender flood, no gradient.
- Cards and chips: white or `#F3F3F1` fill, 1 px `#E5E2DC` hairline, 4–6 px radius, Geist 500
  labels in ink; coral is the single highlight color.
- Draw-on: hairlines draw left to right over 8–10 frames; cards rise 8 px and fade in over 6
  frames with 40–60 ms stagger; chip pops are scale 0.96 → 1.0 over 5 frames, no bounce.
- Lanes/bars in Beat 2: coral fast bar, ink slow bar. Beat 3 checks are ink with one coral
  bracket around the browser outline. Beat 4 enterprise/local cards converge into an ink gate
  with a coral hairline. Beat 6 target diagram uses ink frame + coral `TARGET` label.
- The `PROOF.` composite in Beat 12 is coral `#D5482B` at 92% opacity, 360–420 px, masked behind
  the founder's head and shoulders; it scales 108% → 100% over 8 frames as the phrase lands and
  holds. Fallback if no clean plate: right-half type `EVERY CHANGE / GETS ITS OWN / QA.` in
  coral ink.
- Contrast card in Beat 7: ink `#111110` fills the stage; file chip crosses out with a coral
  strike; branch + browser chips land on white cards; no violet flood.

### 5.5 End card and closing frame

At 1:01.0 the stage cuts to ink `#111110`; the page and timeline stay. The Replay mark builds in
center from 1:01.0 to 1:01.8 with an 80 ms stagger, the `replay` wordmark resolves under it over
1:01.8–1:02.2, and a thin coral bracket closes around the lockup. The URL `[URL]` types on from
1:02.0 to 1:02.5 in Geist or JetBrains Mono 34 px, paper white; its final letter starts coral
and offset 8 px lower, settling white at 1:02.7. `PROOF, NOT PROMISES.` fades up at 1:02.8 in
soft coral `#F08A72`, mono 20 px, tracking +0.14 em. Timeline: all four cards complete with
checks; the playhead keeps moving and reaches the right edge at 1:05.0. Bottom fade stays.
Nothing moves after 1:03.0; hold the final frame clean for the last 2.2 s.

## 6. Visual system

### Palette

| Role | Hex | Use |
| --- | --- | --- |
| Paper | `#FEFDFB` | Page canvas, stage whiteboard ground, light cards, text on ink |
| Ink | `#1B1B19` | Primary text, hairlines, icons, diagram strokes |
| Deep ink | `#111110` | Dark stage grounds, terminal, contrast card, end card, bottom fade |
| Card gray | `#F3F3F1` | Timeline chapter cards, diagram chips |
| Hairline | `#E6E4DF` | Stage border, card borders, ruler baseline |
| Tick | `#CFCDC7` | Ruler ticks |
| Muted | `#8B8983` | Secondary labels, upcoming chapter text |
| Coral | `#D5482B` | Crop marks, playhead, active spinner, active caption word, highlights |
| Soft coral | `#F08A72` | Coral on ink grounds, end-card tagline |
| Grid | `#EFEDE8` | 32 px whiteboard grid inside the stage |
| Replay indigo | `#4338CA` | Brand mark only |
| Replay violet | `#8B5CF6` | Brand mark only |
| Replay pink | `#F0ABFC` | Brand mark only |

No extra brand colors. No gradients except the bottom fade from transparent to `#111110`.
Replay's indigo/violet/pink live in the logo and product UI, not in the editorial chrome; the
editorial chrome is paper, ink, gray and coral, exactly like the reference.

### Typography

- **Chapter labels:** Geist 500–600; 30 px on the timeline; tracking −0.01 em; ink.
- **Timecodes:** Geist 500, 24 px, tabular numerals, tracking +0.01 em; ink `#2B2B29`.
- **Kinetic captions:** Geist 600, 48–56 px on the 1840×1035 stage, 1.22–1.3 line height,
  tight tracking −0.02 em.
- **Labels, chips, lower third, evidence tags:** JetBrains Mono or another OFL mono, 500,
  uppercase, tracking +0.06–0.08 em.
- **Terminal:** real Ghostty/JetBrains Mono capture, no re-typeset fake output.
- **End card:** `replay` wordmark Geist 700 at 130 px inside the stage; URL Geist/JetBrains Mono
  34 px; tagline mono 20 px, tracking +0.14 em.
- **Big type:** 140–200 px inside the stage for contrast card lines; `PROOF.` 360–420 px.

Keep type inside the stage safe area and never let labels run into the timeline footer.

## 7. Sound

### Music brief

- **Tempo and key:** 124 BPM, D minor or F minor; four-bar loop with room for a lift.
  Original synthesized score preferred (clean licensing, exact hits); a licensed track at
  120–126 BPM is the fallback.
- **Instrumentation:** soft analog-style pad, clean kick, rounded sub bass, closed hats with
  light swing, one muted pluck arpeggio, one warm bell/chime for the wordmark. No vocals, no
  sirens, no risers, no EDM drop cliché.
- **Structure:**
  - `0:00.0–0:18.4`: pad + sub pulse only, no kick, no hats. Warm chime on the intro wordmark;
    leave the voice exposed.
  - `0:18.4` on "Replay" in Beat 5: groove enters: kick, bass, hats, pluck. This is the energy
    turn.
  - `0:29.2–0:30.8`: bass and drums drop out for the contrast card; pad and voice carry it.
  - `0:30.8`: groove returns on the evidence beat.
  - `0:38.7–0:43.7`: full groove with a small variation; terminal keys on top.
  - `0:43.7–0:45.4`: full groove under the providers/model cut.
  - `0:45.4–0:52.0`: full groove with a small variation under the first part of Beat 12.
  - `0:52.0–0:56.5`: thin out to pad + filtered pulse for "so every change gets tested
    properly — like your own QA." Soft sub hit on "QA," no crash.
  - `0:56.5–1:01.0`: groove returns for the CTA, completes its phrase.
  - `1:01.0–1:05.0`: final chord rings out under the end card, fading to silence by 1:04.9.
- **Ducking:** sidechain the music to the voice at about −9 dB with a 10 ms attack and 180 ms
  release; no audible pumping. Music sits roughly 10–12 LU under the voice in dense sections.

### Sound-design cue sheet

All levels are mix targets before mastering. Keep sound design sparse; the reference is calm,
so the timeline gets at most a tiny UI tick when a chapter completes.

| Time | Cue | Level | Note |
| --- | --- | --- | --- |
| 0:00.2 | Room tone in | −42 dBFS | Under founder, continuous, fades out before graphics unless needed |
| 0:02.1 | Soft wordmark chime on "Replay" | −24 dBFS | One warm note as the lockup lands; no logo bomb |
| 0:04.0–0:07.8 | Fast bar ticks | −30 dBFS | 6–8 tiny ticks, tapering |
| 0:08.4–0:11.4 | Unit-test check ticks + browser click | −28 dBFS | Three tiny ticks, then one hollow click |
| 0:12.3 | Hook completes / chapter tick | −30 dBFS | Soft click as the spinner becomes a check |
| 0:14.5–0:17.3 | Five manual cursor clicks | −22 dBFS | Dry clicks synced to numbered chips |
| 0:18.4 | Groove in + 3-note rising chime | −18 dBFS | Chime notes roughly D5–F5–A5, 60 ms apart |
| 0:20.2–0:22.2 | Service chip pops | −26 dBFS | Three soft pops, rising in pitch |
| 0:22.8 | URL click | −24 dBFS | Single light tick |
| 0:25.7 | Start click + chapter tick | −16 dBFS | Real click from capture; card check tick underneath at −32 dBFS |
| 0:25.8–0:26.2 | Direction pill pops | −24 dBFS | Four quick pops, 90 ms apart |
| 0:26.5–0:29.0 | Keyboard/UI ticks | −30 dBFS | Sparse, under the voice |
| 0:29.2 | Score break, script strike | −20 dBFS | Paper-crossed-with-pen style strike, not a whoosh |
| 0:30.8 | Groove returns | −18 dBFS | Soft re-entry under the evidence beat |
| 0:31.2–0:34.4 | Evidence exhibit ticks | −25 dBFS | One per exhibit, five total, each a step higher |
| 0:35.0 | Compare card settle | −28 dBFS | One soft tick, no whoosh |
| 0:39.3–0:43.3 | Terminal key ticks | −28 dBFS | Sparse, under the voice; no synthetic output beeps |
| 0:43.9 | Provider/model pop + chapter tick | −26 dBFS | Soft single pop on the cut; chapter tick underneath at −32 dBFS |
| 0:52.0 | Music thins to pad + filtered pulse | — | Filter opens; no drop or whoosh |
| 0:56.1 | Sub hit on "QA" | −17 dBFS | Soft, short, with a 0.6 s tail |
| 0:56.5 | Groove returns on CTA | −18 dBFS | Full phrase builds to the end card |
| 1:01.0 | Stage cut to end card + 3 mark chimes | −22 dBFS | Three small chimes, 80 ms stagger, 2 px mark triangles; no whoosh |
| 1:02.0–1:02.7 | URL type ticks | −28 dBFS | One per character, very quiet |
| 1:04.9 | Silence | — | True silence on the final frames |

### Mix and master

- Voice: high-pass at 80 Hz, gentle de-ess if needed, light compression 2:1, no heavy EQ or
  reverb. Target speech around −16 LUFS short-term in the mix.
- Music: high-pass at 30 Hz, control sub so it does not fight the voice on small speakers.
- SFX: keep peaks below −12 dBFS; nothing should make the voice harder to understand.
- Master: integrated loudness −14 LUFS ±0.5, true peak ≤ −1.0 dBTP, loudness range under 7 LU,
  stereo, 48 kHz. Check the mix on phone speakers and headphones.
- No clipping, no DC offset, no dead air longer than 0.8 s, no abrupt cut to silence before the
  end card resolves.

## 8. Graphics build pipeline

Use the repo's local toolchain and keep the editorial wrapper deterministic and re-renderable:

- **Wrapper and motion layers:** author the 1920×1440 page, stage, coral crop marks, timeline,
  icons, captions and end card as HTML/CSS/SVG with a pure `renderFrame(t)` function (the
  pattern in `../gtm/video/scenes.html`). Render at 1920×1440. All positions and timings are
  parameterized from [SCRIPT.md](SCRIPT.md) and this file; do not hand-keyframe each render.
- **Stage content:** real footage/UI/pickup layers are composited inside the stage region only;
  alpha-mask the stage rounded corners and border in the wrapper so every beat is clipped
  identically.
- **Fonts:** Geist comes from `node_modules/@fontsource-variable/geist`; use Geist tabular
  numerals for timecodes and labels. Geist Mono is not bundled; use JetBrains Mono from the
  local OFL folder for small mono labels, evidence tags and terminal text.
- **Compositing and edit:** if using ffmpeg, the bundled binary under
  `../gtm/.venv/lib/python3.13/site-packages/imageio_ffmpeg/binaries/` works even though the
  Homebrew `ffmpeg`/`ffprobe` on this machine is currently missing `libx265.215.dylib`. Use the
  bundled binary or fix the Homebrew link before starting the edit.
- **No new runtime dependencies in the Replay app.** Launch assets live in `launch/` and are
  not imported by `web/` or `src/`.

## 9. Export and QC

### Files to deliver

| File | Spec |
| --- | --- |
| `exports/replay-launch-65s-4x3.mp4` | 1920×1440, 24.000 fps, 65.000 s, H.264 High yuv420p, AAC 320 kbps, −14 LUFS, ≤ −1 dBTP |
| `exports/replay-launch-thumbnail.jpg` | 1440×1080, JPEG quality 90, from Beat 12, the intro or the end card |
| `exports/replay-launch-65s-4x3.srt` | Optional burned-in caption file for upload, derived from the script and final read |
| `exports/replay-launch-65s-16x9.mp4` | Optional 1920×1080 re-layout (stage + compact footer), same loudness and grade |
| `launch/EDIT_NOTES.md` | Final timecodes, chosen takes, any claim swaps and remaining caveats |

### QC checklist

- [ ] Runtime is 65.000 s ±2 frames; first frame is picture, last frame is clean.
- [ ] Canvas is 1920×1440 (4:3); stage is 1840×1035 at x=40, y=32, rounded 18 px, with four
      coral crop marks 12 px outside the corners.
- [ ] Page, crop marks and timeline stay locked for the whole film; only the stage cuts and
      the timeline state animates.
- [ ] Timeline chapter cards, labels and timecodes match the script: Hook 0:00.0–0:12.3,
      Problem/Solution 0:12.3–0:25.7, Features/Examples 0:25.7–0:45.4, Outro 0:45.4–1:05.0.
- [ ] Playhead x follows linear progress across x=40→1880 over 65.0 s and lands on each
      chapter edge at the right time.
- [ ] Icons: spinner rotates on the active chapter; check draws in when a chapter completes;
      upcoming cards are quiet; all four checks are present during the end card.
- [ ] All 13 lines are intelligible without captions; no clipped consonants or clipping.
- [ ] Every caption word appears within 2 frames of its spoken onset and never covers a face,
      stage edge or timeline label.
- [ ] "Replay" lands as the product name in the Beat 1 intro and the Beat 5 turn; the wordmark
      makes it stick.
- [ ] The four directions in the demo are real and readable; all four honest `Failed` verdicts
      are visible on the compare beat and match the recorded sessions.
- [ ] Beat 8 exhibits are real Replay output from group `g-c66s-a7cf58b335ed`: Primary flows
      finding, step screenshot, Edge cases 422 console/network rows, Primary flows trace and
      video. No mock logs, rows or screenshots.
- [ ] Beat 10 shows the real fix loop from the terminal: `bookmarks/views/bookmarks.py` edit,
      rebuild, and `Fixed and verified.` report. No synthetic terminal typed over footage.
- [ ] Beat 11 providers/model picker is real UI; no fake provider or model rows.
- [ ] Beat 12 keeps the founder warm and honest on "first version — rough edges and all"; the
      coral `PROOF.` composite sits behind the silhouette cleanly and does not clip the face.
- [ ] Light-mode Replay UI is sharp and not clipped; the raw capture's real cursor and click
      pulse are intact on screen.
- [ ] No fake metrics, mock logs, placeholder URLs or dead links remain on screen.
- [ ] The Beat 13 "MIT open source" line and end-card URL match repo visibility and licensing
      on launch day.
- [ ] Founder audio is in sync on every cut (clap check); no visible drift on long clips.
- [ ] Skin tones are natural; whites on paper and light app do not clip; ink text and dark UI
      shadow detail survive.
- [ ] Integrated loudness −14 ±0.5 LUFS; true peak ≤ −1.0 dBTP; no clipping; phone-speaker
      check passes.
- [ ] End card URL and tagline are readable for at least 2.2 s with motion stopped.
- [ ] Full decode check passes: `ffmpeg -v error -i exports/replay-launch-65s-4x3.mp4 -f null -`
      returns no errors and the expected frame count.
- [ ] Make a contact sheet of 12 evenly spaced frames and review the whole film once at 1× with
      sound, once muted, and once on a phone.
