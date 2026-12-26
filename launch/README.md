# Replay — launch video (about a minute)

**Status:** V4 script with the cozy founder intro, honest first-version close and the reference
editorial edit style applied.
**Format:** 65.0 s · 4:3 editorial master, 1920×1440, 24 fps · fixed 16:9 stage inside a
warm-white page · chapter timeline underneath · stereo mix at −14 LUFS. Optional 16:9 re-layout
export.
**Logline:** Your coding agent says "done." Replay proves it.
**Tagline:** Proof, not promises.

This is a founder-led launch film with the warm script we settled on and the edit grammar from
the reference screenshot you sent. The picture lives inside one fixed editorial page: warm-white
4:3 canvas, a rounded 16:9 video stage framed by four coral crop marks, and a persistent chapter
timeline underneath with tabular timecodes, a coral playhead, and four cards — `Hook`,
`Problem/Solution`, `Features/Examples`, `Outro`. The active card carries a small rotating
spinner; completed cards snap to hand-drawn checks. The page never cuts or scrolls; only the
picture inside the stage changes. Captions are word-by-word kinetic type inside the stage.
Script: 13 short lines, 155 words, 65 seconds.

## What is in this kit

| File | Purpose |
| --- | --- |
| [SCRIPT.md](SCRIPT.md) | The 13 spoken beats, editorial wrapper, timecodes, on-screen copy, delivery notes, footage map, claim swaps |
| [PROMPTER.md](PROMPTER.md) | Clean read-only version of the 13 lines for the recording session |
| [SHOTLIST.md](SHOTLIST.md) | Founder recording setup, real footage and session inventory, pickups, graphics inventory |
| [EDIT.md](EDIT.md) | Exact editorial layout geometry, motion system, timeline animation, palette, sound, export and QC |
| `footage/` | Local-only recording and founder drop folder (git-excluded) |
| `exports/` | Local-only output folder (git-excluded) |

## The 65 seconds — same four chapters as the timeline

| Chapter | Time | Beats |
| --- | --- | --- |
| Hook | 0:00.0–0:12.3 | "Hey, I'm Roshan. We're building Replay." / code being written faster than we can test it / unit tests aren't enough to prove the app works |
| Problem/Solution | 0:12.3–0:25.7 | Enterprise or local dev: the bottleneck is running the code and testing by hand / "That's what Replay is for." / a disposable target per branch and an agent that tests it in a real browser |
| Features/Examples | 0:25.7–0:45.4 | Real light-mode run; no hand-written scripts; real evidence; compare four directions; same coding agent fixes, rebuilds, verifies; bring your own model |
| Outro | 0:45.4–1:05.0 | First version, rough edges and all; committed to the best verification; every change tested like its own QA; MIT open-source CTA; end card |

## What I need from you

1. **Name check.** Confirm the spelling and pronunciation of "Roshan" for the intro lower
   third (`ROSHAN · FOUNDER, REPLAY`) and the spoken hello. If you want a credential line,
   `PREVIOUSLY [CREDENTIAL]` can sit as a second lower-third line at no time cost, or be spoken
   as one extra sentence.
2. **Final CTA and URL.** The script says "Replay is MIT open source. Run it on your repo
   today." The repo carries an MIT license, but `github.com/NekoResearch/replay` is not public
   yet. Confirm MIT open source is true and public on launch day and give me the exact URL for
   the end card. Otherwise use the "live today" or "early access" swaps in [SCRIPT.md](SCRIPT.md).
3. **Your recording.** Record the 13 lines on camera using [PROMPTER.md](PROMPTER.md) and the
   setup in [SHOTLIST.md](SHOTLIST.md), then drop the originals in `launch/footage/`. No screen
   recording is needed from you: the real product capture is already done.
4. **Aspect confirmation.** I matched the reference's 4:3 page (1920×1440) as the primary
   master so the stage, crop marks and timeline sit exactly like the screenshot. If you want
   16:9 as the primary master instead, say so; it will be a re-layout of the same system, not a
   crop.

## Real capture already on disk

- `launch/footage/replay-launch-flow-raw.mov`: 2560×1440, 59.86 fps average, 6 min 18 s,
  H.264 `.mov`, silent. Ghostty + opencode TUI start the Linkding target on port 50700; Edge
  opens Replay, switches to light mode via the command palette, types
  `End to end test the application`, starts four directions, shows compare and session
  evidence, plays the recorded browser video, then the same opencode session fixes the bug and
  reports `Fixed and verified.`
- `launch/footage/replay-launch-flow-markers.json`: exact timestamps for each beat.
- `launch/footage/replay-launch-flow-notes.md`: specs, flow summary, edit beat suggestions.
- `launch/footage/replay-launch-flow-stills/` and contact sheet: quick review frames.
- Real run group `g-c66s-a7cf58b335ed` in `data/web-sessions`:
  - `s-c66s-93bcd8e90e1f` Primary flows — failed, 12 steps, 1 blocker finding
    (`Bookmark creation fails to save — form.save() removed from new() view`)
  - `s-c66w-6e333e5327f4` Edge cases — failed, 38 steps, 5 findings, real 422 console/network
  - `s-c66w-3de0de611e07` Navigation and stubs — failed, 39 steps, 5 findings
  - `s-c66w-7699f7b22a16` State and reliability — failed, 32 steps, 3 findings

After recording, the Linkding branch was returned to its intentional bug state (`form.save()`
removed from `new()`) and the target was reset/restarted on port 50700, so the demo remains
reproducible. The fix lives in the capture.

## What I will handle once the footage lands

- Build the fixed editorial wrapper: 1920×1440 page, rounded 16:9 stage, four coral crop marks,
  chapter timeline with ruler, timecodes, cards, spinner/checks and continuous playhead.
- Crop and speed-ramp the real 1440p/60 capture into the stage and capture clean pickups for the
  evidence exhibits, compare grid, providers picker and model picker.
- Build the re-themed diagrams, kinetic captions, coral `PROOF.` composite and end card inside
  the stage in paper, ink and coral.
- Cut, sound-design and mix the 65-second 4:3 master, plus a thumbnail, an optional adapted
  16:9 version and optionally a strict 60-second cut.

## Production notes

- The edit style is locked to the reference: warm-white page, one rounded 16:9 stage, coral
  corner crop marks, persistent chapter timeline with Hook / Problem/Solution /
  Features/Examples / Outro cards, coral playhead, spinner-to-check chapter transitions, bottom
  page fade, and calm word-by-word captions inside the stage. No triangle wipes, glitch effects,
  zooms or full-frame lavender floods.
- Palette: paper `#FEFDFB`, ink `#1B1B19`, deep ink `#111110`, card gray `#F3F3F1`, hairline
  `#E6E4DF`, coral `#D5482B`, soft coral `#F08A72`. Replay's indigo/violet/pink stay in the logo
  and real product UI only. Type is Geist with JetBrains Mono for small mono labels.
- No invented product UI, fake bugs, fake timings or fake metrics. All product shots and
  evidence exhibits come from the real app and group `g-c66s-a7cf58b335ed`, with only framing,
  speed ramps and callout graphics added.
- The demo is honest: the branch really breaks bookmark creation, all four directions really
  return `Failed`, and all four catch the same missing `form.save()`. Compare shows their real
  counts; do not recast them as passes.
- The timeline is truthful: its four chapters start at 0:00.0, 0:12.3, 0:25.7 and 0:45.4, and
  the Outro card runs through the end card to 1:05.0. Card widths and the playhead map real
  duration.
- The founder records every line to camera. The edit chooses when to show the face and when to
  cover with product footage; Beat 4 and Beats 6–11 are covered by product or diagram footage,
  and Beat 12 lands back on the founder.
- The first-version close is honest, not apologetic. "Rough edges and all" is warm and
  self-aware; the commitment to "the best verification for your code" and "your own QA" is the
  promise. The end card keeps `PROOF, NOT PROMISES.` as the final tagline.

## Open creative choices (my recommendation first)

- **Aspect:** 4:3 editorial master (1920×1440) matches the reference exactly. A 16:9 re-layout
  is the secondary deliverable for YouTube-style upload; a strict 60.0 s cut is also possible if
  you want it tighter.
- **Timeline labels:** use the reference's exact four labels — Hook, Problem/Solution,
  Features/Examples, Outro — mapped to our four existing blocks. Clean, familiar, and already
  truthful to the script.
- **Hero image:** a giant coral `PROOF.` behind the founder on Beat 12's commitment line,
  depth-composited so the founder's head sits in front of it. Requires the clean background
  plate listed in [SHOTLIST.md](SHOTLIST.md). Fallback is coral type in the right half.
- **Fix loop as proof:** Beat 10 holds the real `Fixed and verified.` terminal result inside the
  ink stage before the honest close. If the cut feels crowded, trim the providers/model cut,
  not the terminal edit line.
- **Music:** original minimal electronic bed at 124 BPM, synthesized for this cut, so every
  drop, tick and button click is ours and there is no licensing question.
