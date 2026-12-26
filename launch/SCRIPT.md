# Replay launch film — script and beat sheet

**Runtime:** 65.0 s · **Spoken words:** 155 · **Read:** ~155–165 wpm while speaking; beat
timings include pauses and visual holds.
**Voice:** one founder, direct to camera, warm and unhurried.
**Format:** 4:3 editorial master, 1920×1440, 24 fps, with a persistent 16:9 stage and chapter
timeline (reference style; exact build in [EDIT.md](EDIT.md)).
**Proof source:** the real Linkding `feature/bookmark-create` flow captured on 2026-12-26
(`launch/footage/replay-launch-flow-raw.mov`, markers in `replay-launch-flow-markers.json`).

**Rule:** every spoken line is recorded to camera. The edit covers Beat 4 and Beats 6–11 with
the real Replay recording and its real sessions and artifacts. No mock UI, invented findings,
fake timings or placeholder logs. Keep the tone cozy, clean and simple.

## Editorial wrapper — the reference style

Every beat lives inside one fixed editorial page, matching the reference screenshot:

- Warm-white 4:3 page (`#FEFDFB`) with a rounded 16:9 stage at x=40, y=32, 1840×1035. All
  founder, diagram, product and end-card picture happens inside this stage. The stage cuts; the
  page never does.
- Four coral crop marks (`#D5482B`, 2 px, 30 px arms) sit 12 px outside the four stage corners.
- Under the stage is a persistent timeline: tabular timecodes (`0:00:00`, `0:12:07`,
  `0:25:17`, `0:45:10`, `1:05:00`), a quiet ruler of ticks, and four time-proportional chapter
  cards — `Hook`, `Problem/Solution`, `Features/Examples`, `Outro`. The active chapter shows a
  small rotating spinner; completed chapters show a hand-drawn check. A 2 px coral playhead
  travels linearly across the ruler from x=40 to x=1880 over the full 65 s.
- Palette is paper, ink and coral, with Replay's indigo/violet/pink living only in the real
  logo and product UI. No full-frame lavender or purple floods. See [EDIT.md](EDIT.md) §2–§6
  for geometry, animation timing and type specs.

## Full script in one block

> Hey, I'm Roshan. We're building Replay.
>
> A lot of code is being written — faster than we can test it.
>
> Unit tests aren't enough. They don't prove the app actually works.
>
> Enterprise or local dev — the bottleneck is running the code and testing by hand.
>
> That's what Replay is for.
>
> Every branch gets a disposable target, and an agent tests it in a real browser.
>
> It clicks, types, and checks what the app does. No hand-written test scripts.
>
> Every finding comes with evidence: screenshot, console, network, trace, and video.
>
> Run four directions at once, and compare what each caught.
>
> Hand findings to your coding agent. It fixes the bug, rebuilds, and verifies.
>
> Bring your own model.
>
> This is our first version — rough edges and all. We're committed to building the best
> verification for your code, so every change gets tested properly — like your own QA.
>
> Replay is MIT open source. Run it on your repo today.

## Recording blocks — same four blocks as the timeline chapters

Record each line as its own clip with one second of silence before and after. Look down the lens
for every line. Clap once at the top of each clip so picture and audio sync is trivial to find.

| Chapter | Beats | Lines | Words | Time in film |
| --- | --- | --- | --- | --- |
| Hook | 1–3 | Hey, I'm Roshan. We're building Replay. / A lot of code is being written — faster than we can test it. / Unit tests aren't enough. They don't prove the app actually works. | 30 | 0:00.0–0:12.3 |
| Problem/Solution | 4–6 | Enterprise or local dev — the bottleneck is running the code and testing by hand. / That's what Replay is for. / Every branch gets a disposable target, and an agent tests it in a real browser. | 34 | 0:12.3–0:25.7 |
| Features/Examples | 7–11 | It clicks, types, and checks what the app does. No hand-written test scripts. / Every finding comes with evidence: screenshot, console, network, trace, and video. / Run four directions at once, and compare what each caught. / Hand findings to your coding agent. It fixes the bug, rebuilds, and verifies. / Bring your own model. | 51 | 0:25.7–0:45.4 |
| Outro | 12–13 | This is our first version — rough edges and all. We're committed to building the best verification for your code, so every change gets tested properly — like your own QA. / Replay is MIT open source. Run it on your repo today. | 40 | 0:45.4–1:01.0 (end card to 1:05.0) |

## Beat sheet

### Beat 1 · Intro · 0:00.0–0:03.1 · 6 words

**Spoken**
> Hey, I'm Roshan. We're building Replay.

**Visual.** Frame one is already the editorial page: warm-white canvas, the 16:9 stage with the
founder full-bleed (Camera A, center-right, warm room, relaxed shoulders, a small real smile,
looking down the lens), and the timeline assembling quietly beneath while the first line plays.
No logo sting before the voice. On "Roshan" a warm-white editorial lower third slides up inside
the stage's lower-left: a 2 px coral left rule, mono ink `ROSHAN · FOUNDER, REPLAY`, plus a
second line `PREVIOUSLY [CREDENTIAL]` only if it is true and useful. On "Replay" (about
`0:02.1`) the Replay wordmark and mark fade in beside the founder in the left third. The
timeline's Hook card shows its spinner; the playhead is moving.

**On-screen copy.** Kinetic caption inside the stage: `Hey, I'm Roshan. / We're building
Replay.` plus the lower third and wordmark.

**Audio.** Room tone and a soft pad from frame one, no beat. One warm, low chime on "Replay" as
the wordmark lands, no logo bomb.

---

### Beat 2 · Code is moving faster · 0:03.1–0:08.0 · 13 words

**Spoken**
> A lot of code is being written — faster than we can test it.

**Visual.** Hard cut inside the stage to the warm paper grid (`#FEFDFB`, 32 px grid `#EFEDE8`).
Two lanes build side by side. Top lane `CODE BEING WRITTEN`: a coral `#D5482B` bar fills the
full lane in about half a second, shedding tiny diff-line ticks. Bottom lane `TESTING IT`: an
ink bar crawls to roughly one fifth of the lane and stalls on a slow blinking cursor. The gap
between the bars is the whole argument. The page, crop marks and timeline stay fixed; Hook is
still the active chapter.

**On-screen copy.** Kinetic caption lower-left inside the stage: `A lot of code is being
written — / faster than we can test it.` Lane labels in mono: `CODE BEING WRITTEN`,
`TESTING IT`.

**Audio.** Pad plus a soft pulse. Light mechanical ticks under the fast bar; the slow bar gets
one weak tick, then nothing.

---

### Beat 3 · Unit tests aren't enough · 0:08.0–0:12.3 · 11 words

**Spoken**
> Unit tests aren't enough. They don't prove the app actually works.

**Visual.** Inside the same stage, the paper board slides left just enough to continue the
thought. A warm-white card labelled `UNIT TESTS` with a hairline border holds three ink
checkmarks ticking in. A thin ink hairline runs right into a clean browser outline with a
cursor ring hovering inside it. The checkmarks stop at the edge of the browser; a single coral
bracket closes around the unanswered window. No fake test logs, no fake app state; this is a
diagram, not product footage. At `0:12.3` the timeline's Hook spinner snaps to a check and the
Problem/Solution card takes over.

**On-screen copy.** Kinetic caption lower-left inside the stage: `Unit tests aren't enough. /
They don't prove the app actually works.` Small mono label under the browser outline: `DOES THE
APP ACTUALLY WORK?`

**Audio.** Soft tick per checkmark, one hollow click on the browser, pad continues, no groove.
A tiny soft chapter tick at `0:12.3`.

---

### Beat 4 · The bottleneck · 0:12.3–0:17.6 · 14 words

**Spoken**
> Enterprise or local dev — the bottleneck is running the code and testing by hand.

**Visual.** Inside the stage, `0:12.3–0:14.5`: paper grid continues; two warm-white cards,
`ENTERPRISE` and `LOCAL DEV`, feed hairlines into one narrow ink gate labelled `RUN + TEST BY
HAND`, with a small queue of branch chips waiting behind it. `0:14.5–0:17.6`: hard cut inside
the stage to real footage from the Primary flows browser video
(`s-c66s-93bcd8e90e1f/artifacts/video.webm`), full-bleed. The founder's point becomes literal:
log in, click Add bookmark, type a URL, type a title, click Save, land on an empty bookmark
list. Each action pops a warm-white numbered chip (`1`–`5`) with a coral numeral; a coral boxed
`BY HAND` stamp sits top-right. Speed-ramp the waits; keep the actions readable.

**On-screen copy.** Kinetic caption lower-left inside the stage: `Enterprise or local dev — /
the bottleneck is running the code / and testing by hand.` Diagram labels: `ENTERPRISE`,
`LOCAL DEV`, `THE BOTTLENECK`, `RUN + TEST BY HAND`.

**Audio.** Pad plus a soft pulse. Five dry click ticks synced to the numbered manual actions.
No groove yet; the voice carries the problem. Timeline stays on Problem/Solution.

---

### Beat 5 · Turn and name · 0:17.6–0:20.1 · 5 words

**Spoken**
> That's what Replay is for.

**Visual.** Hard cut inside the stage to the founder on Camera B, full-bleed, slightly left of
center, warm and open. No wipe, no triangles; the page and timeline hold still while the
picture changes. On "Replay" (about `0:18.4`) the Replay wordmark resolves beside the founder
on the right with the real mark, and `AGENTIC END-TO-END VERIFICATION` types on in mono under
it. Hold the last 0.7 s on the founder with the lockup; let the smile arrive here.

**On-screen copy.** `That's what Replay is for.` → big wordmark `replay` → `AGENTIC END-TO-END
VERIFICATION`.

**Audio.** The full groove enters on "Replay" (about `0:18.4`): kick, round bass, light hats. A
short rising three-note chime on the mark, low and soft. Everything before this is pad only.

---

### Beat 6 · A target for every branch · 0:20.1–0:25.7 · 15 words

**Spoken**
> Every branch gets a disposable target, and an agent tests it in a real browser.

**Visual.** Hard cut inside the stage to the warm paper grid. Left: a warm-white branch card
`feature/bookmark-create` with the real diff stat (`1 file changed, 1 deletion(-)`). A hairline
draws right into an ink corner-bracketed frame labelled `TARGET` in coral. Inside, real stack
chips pop in: `web · Django`, `proxy · nginx`, `sqlite volume`. A thin lock line closes around
the frame, then a warm-white URL pill types under it: `http://127.0.0.1:50700` with `ONE URL ·
DISPOSABLE` beside it. On "and an agent tests it in a real browser" (about `0:23.4`), hard cut
inside the stage to the real recording at `65.3 s`: opencode's `replay-target` setup output
showing the target healthy at `http://127.0.0.1:50700`, then one second of the real Linkding
app. No mock terminal. At `0:25.7` the timeline moves from Problem/Solution to
Features/Examples.

**On-screen copy.** `TARGET · DISPOSABLE · HERMETIC · ONE URL` in mono labels.
Kinetic caption along the bottom inside the stage: `Every branch gets a disposable target, /
and an agent tests it in a real browser.`

**Audio.** One soft chip pop per service, one click on the URL, groove continues; soft chapter
tick at `0:25.7` under the Start click.

---

### Beat 7 · Real run and no test scripts · 0:25.7–0:30.8 · 13 words

**Spoken** (from `0:25.9`)
> It clicks, types, and checks what the app does. No hand-written test scripts.

**Visual.** `0:25.7–0:29.2`: hard cut inside the stage to the real light-mode Replay recording,
full-bleed. The typed instruction is `End to end test the application`; the cursor clicks
**Start agent** and four direction pills pop in a row: `Primary flows`, `Edge cases`, `Navigation
and stubs`, `State and reliability`. A warm-white mono tag snaps top-right on coral:
`ONE PROMPT → FOUR DIRECTIONS`. Speed-ramp the recorded 161 s run (raw `88.4 s` to `253.7 s`) so
the product reads as work: steps fill in, screenshots flip, and the four cards count up. Keep
the final `Failed` verdicts and real findings legible; never speed-ramp the verdicts.
`0:29.2–0:30.8`: hard cut on the sentence break to the ink stage (`#111110`) with a faint
plus-grid. A warm-white file chip `test_bookmark_create.py` gets a coral strike and slides out;
a branch glyph `feature/bookmark-create` and a browser glyph snap in as warm-white cards inside
thin coral corner brackets. Type builds word by word, massive and centered. Timeline's
Features/Examples spinner is active; the page holds still.

**On-screen copy.** `ONE PROMPT → FOUR DIRECTIONS`; kinetic caption lower-left inside the
stage for the first half: `It clicks, types, and checks / what the app does.` Contrast card:
`NO HAND-WRITTEN TEST SCRIPTS.` then `JUST THE BRANCH + THE APP.`

**Audio.** Real click on Start; groove full; soft keyboard ticks; one pop per direction pill.
At `0:29.2` bass and drums drop out; one dry strike as the script file is crossed out, voice
alone. Groove returns on the evidence beat at `0:30.8`.

---

### Beat 8 · Evidence · 0:30.8–0:34.9 · 11 words

**Spoken**
> Every finding comes with evidence: screenshot, console, network, trace, and video.

**Visual.** Hard cut inside the stage to the real light-mode Session page for Primary flows
(`s-c66s-93bcd8e90e1f`) and expand its finding. A coral bracket pins the finding title and
severity. Then five quick exhibits, all full-bleed inside the same stage, each pinned with a
warm-white mono callout tag and coral index as the word is spoken:

1. `SCREENSHOT` — a real step screenshot from the Primary flows session
   (`artifacts/steps/0011.png`, the empty bookmark list) in the image lightbox, with the step
   number pinned. The finding card itself carries the steps and expected/actual text:
   `Bookmark creation fails to save — form.save() removed from new() view` (blocker).
2. `CONSOLE` — the Logs tab from Edge cases (`s-c66w-6e333e5327f4`), highlighting a real console
   error: `Failed to load resource: the server responded with a status of 422`.
3. `NETWORK` — the network rows from the same Edge cases session, highlighting the real `422`
   on `http://127.0.0.1:50700/bookmarks/new`.
4. `TRACE` — the Primary flows Playwright trace (`artifacts/trace.zip`) opened to its timeline
   or screenshot, with the real step visible.
5. `VIDEO` — the Primary flows recorded browser video (`artifacts/video.webm`, 53.24 s) playing
   the failed save flow.

Every exhibit is real Replay output from the recorded run. Do not invent a log line, network
row, status code or screenshot. If a specific row cannot be captured cleanly, use another real
row from the same session rather than staging one. No nested window chrome; the stage is the
frame.

**On-screen copy.** Stacked callout tags: `FINDING`, `SCREENSHOT`, `CONSOLE`, `NETWORK`,
`TRACE`, `VIDEO`. Kinetic caption inside the stage: `Every finding comes with evidence: /
screenshot, console, network, trace, and video.`

**Audio.** One clean tick per callout tag, pitched up a step each time; groove returns.

---

### Beat 9 · Compare · 0:34.9–0:38.7 · 10 words

**Spoken**
> Run four directions at once, and compare what each caught.

**Visual.** Hard cut inside the stage to the real Compare page for this run:
`http://127.0.0.1:4174/compare/g-c66s-a7cf58b335ed`. Start tight on the Primary flows card and
pull back or scroll to reveal the 2×2 grid. Cards, with their real counts:

- `Primary flows · Failed · 12 steps · 1 finding`
- `Edge cases · Failed · 38 steps · 5 findings`
- `Navigation and stubs · Failed · 39 steps · 5 findings`
- `State and reliability · Failed · 32 steps · 3 findings`

At "compare," a coral corner bracket snaps around all four cards; a warm-white mono counter
ticks: `4 DIRECTIONS · 1 PROMPT · ALL FOUR CAUGHT IT`. Cursor highlight rests on the Primary
flows finding. All four failed because the branch really is broken: all four independent
directions caught the same missing `form.save()` call.

**On-screen copy.** `FOUR DIRECTIONS. ONE PROMPT.` and `COMPARE WHAT EACH ONE CAUGHT.`
Kinetic caption lower-left inside the stage.

**Audio.** Groove continues, no extra hit; let the card layout and the founder's voice carry it.

---

### Beat 10 · Fix loop · 0:38.7–0:43.7 · 13 words

**Spoken**
> Hand findings to your coding agent. It fixes the bug, rebuilds, and verifies.

**Visual.** Hard cut inside the stage to the real Ghostty/opencode terminal from the same
session (raw `311.6 s` to `376.9 s`), cropped and punched in on the ink terminal. The fix prompt
is already typed: `Replay found that creating a bookmark fails: the form redirects but the
bookmark is never saved. Fix the bug, rebuild the Replay target, and verify the fix.`
Speed-ramp the agent's work so the legible beats land: the edit adding `form.save()` in
`bookmarks/views/bookmarks.py`, the target rebuild command, and the final report beginning
`Fixed and verified.` A warm-white mono tag stays docked: `SAME CODING AGENT · FIX → REBUILD →
VERIFY`. Never fake terminal lines or timings.

**On-screen copy.** `SAME CODING AGENT` · `FIX → REBUILD → VERIFY`.

**Audio.** Groove continues; soft key ticks under the edit and rebuild. Real terminal text
carries the proof, no extra whoosh or synthetic output beeps.

---

### Beat 11 · Bring your own model · 0:43.7–0:45.4 · 4 words

**Spoken**
> Bring your own model.

**Visual.** Quick hard cut inside the stage to real Settings → Providers and the model picker in
the light Replay UI. Show the provider rows, then open the model picker for a beat. Warm-white
chips on paper: `BRING YOUR OWN MODEL` and `APP + CODING AGENT`. Real UI only; no fake model
list. At `0:45.4` the timeline completes Features/Examples and the Outro card becomes active.

**On-screen copy.** `BRING YOUR OWN MODEL` · `APP + CODING AGENT`.

**Audio.** Groove continues; one soft pop on the cut to the providers/model picker; soft
chapter tick at `0:45.4`.

---

### Beat 12 · First version and proof · 0:45.4–0:56.5 · 29 words

**Spoken**
> This is our first version — rough edges and all. We're committed to building the best
> verification for your code, so every change gets tested properly — like your own QA.

**Visual.** Hard cut inside the stage to the founder on Camera A, frontal, center, warm and
direct. Keep the first two sentences intimate and clean on the face, with the kinetic captions
carrying the words. As "the best verification for your code" lands (about `0:50.2`), use the
clean background plate to composite a giant `PROOF.` behind them in coral `#D5482B` at 92%,
their head and shoulders in front of the word. The word settles from 108% to 100% over 8 frames
and holds through "your own QA." Thin brackets close around the word, not around the founder.
Let a small, real smile arrive at the end of the line. Fallback if there is no clean plate:
keep the founder center-left and build the type in the right half: `EVERY CHANGE` / `GETS ITS
OWN` / huge coral `QA.` The timeline's Outro card spins through this beat; the page and
timeline stay fixed.

**On-screen copy.** Kinetic caption inside the stage for the first two sentences; giant coral
`PROOF.` behind the founder for the promise.

**Audio.** Groove continues through the first part of the line (with a small variation), then
thins to pad plus a filtered pulse at `0:52.0` under "so every change gets tested properly."
Soft sub hit on "QA" (about `0:56.1`), no crash. Groove returns on the CTA at `0:56.5`.

---

### Beat 13 · CTA · 0:56.5–1:01.0 · 11 words

**Spoken**
> Replay is MIT open source. Run it on your repo today.

**Visual.** Hard cut inside the stage to the founder on Camera B, closer, relaxed, a real
smile. Kinetic type builds in the left third. The last line lands as a coral pill: `[URL]` or
`LINK IN POST` until the URL is confirmed. Hold the smile for a half beat. At `1:01.0` the
timeline's Outro spinner snaps to a check as the stage cuts to the end card.

**On-screen copy.** `REPLAY IS MIT OPEN SOURCE.` / `RUN IT ON YOUR REPO TODAY.` plus `[URL]`.

**Audio.** Groove completes its phrase and lands on the stage cut at `1:01.0`.

---

### End card · 1:01.0–1:05.0 · no voice

**Visual.** Inside the fixed stage, hard cut to deep ink (`#111110`); the warm-white page,
coral crop marks and timeline remain. The real Replay mark builds in center, three offset
triangles with an 80 ms stagger, and the `replay` wordmark resolves beneath it. Thin coral
brackets close around the lockup. The URL types on in mono, paper white; its final letter drops
in from a coral offset and settles white. Tagline `PROOF, NOT PROMISES.` fades up under the URL
in soft coral `#F08A72`. On the timeline all four cards now show checks; the playhead keeps
moving and reaches the right edge at `1:05.0`. Bottom fade stays. Hold still, fully readable,
for the last 2.2 s.

**On-screen copy.** Mark + `replay` + `[URL]` + `PROOF, NOT PROMISES.`

**Audio.** Three small mark chimes at 80 ms stagger and the final chord rings out. No voice, no
swish, no extra sting. Fade to true silence at `65.0 s`.

## Timing summary

| Beat | In | Out | Seconds | Words | Delivery |
| --- | --- | --- | --- | --- | --- |
| 1 Intro | 0:00.0 | 0:03.1 | 3.1 | 6 | Warm, relaxed, a real smile. Clear "Roshan," land "Replay." |
| 2 Code is moving faster | 0:03.1 | 0:08.0 | 4.9 | 13 | Conversation speed, plain. Small push on "faster." |
| 3 Unit tests | 0:08.0 | 0:12.3 | 4.3 | 11 | Matter-of-fact. Full stop after "enough." |
| 4 Bottleneck | 0:12.3 | 0:17.6 | 5.3 | 14 | Relatable, steady. Land "running the code" and "by hand." |
| 5 Turn and name | 0:17.6 | 0:20.1 | 2.5 | 5 | Drop the shoulders. "Replay" is the downbeat. Small smile. |
| 6 A target for every branch | 0:20.1 | 0:25.7 | 5.6 | 15 | Measured. "Target" crisp; "real browser" firm. |
| 7 Real run | 0:25.7 | 0:30.8 | 5.1 | 13 | VO at 0:25.9. A touch quicker; second sentence dry and final. |
| 8 Evidence | 0:30.8 | 0:34.9 | 4.1 | 11 | Weight on "evidence." Crisp list; each item its own beat. |
| 9 Compare | 0:34.9 | 0:38.7 | 3.8 | 10 | Lift on "four directions" and "compare." |
| 10 Fix loop | 0:38.7 | 0:43.7 | 5.0 | 13 | Practical, calm. Land "rebuilds" and "verifies." |
| 11 Bring your own model | 0:43.7 | 0:45.4 | 1.7 | 4 | Light, confident, quick. |
| 12 First version and proof | 0:45.4 | 0:56.5 | 11.1 | 29 | Honest and warm. Slow down on "best verification" and "your own QA." |
| 13 CTA | 0:56.5 | 1:01.0 | 4.5 | 11 | Warm, inviting. Clear "MIT open source"; "today" is the button. |
| End card | 1:01.0 | 1:05.0 | 4.0 | — | No voice. Hold for 2.2 s after the URL lands. |

## Footage map for the edit

All times are seconds from recording start in
`launch/footage/replay-launch-flow-raw.mov`; full notes are in
`launch/footage/replay-launch-flow-notes.md`.

| Beat | Real source |
| --- | --- |
| 4 | `data/web-sessions/s-c66s-93bcd8e90e1f/artifacts/video.webm` or raw `275.2 s` onward |
| 6 | Raw `18.3–65.3 s` (`replay-target` setup) and `73.1–85.9 s` (light-mode app), plus real app at `http://127.0.0.1:50700` |
| 7 | Raw `85.9–88.4 s` prompt and Start click, `88.4–253.7 s` live run |
| 8 | Primary flows `s-c66s-93bcd8e90e1f`: finding, steps `steps/0011.png`, `trace.zip`, `video.webm`; Edge cases `s-c66w-6e333e5327f4`: real 422 console/network logs |
| 9 | `http://127.0.0.1:4174/compare/g-c66s-a7cf58b335ed` or raw `253.7–258.9 s` |
| 10 | Raw `311.6–376.9 s` fix loop |
| 11 | Settings → Providers and model picker pickup |
| 12 | Founder on Camera A plus clean plate for `PROOF.` |

The four recorded sessions in group `g-c66s-a7cf58b335ed` are:

- `s-c66s-93bcd8e90e1f` — Primary flows, failed, 12 steps, 1 finding
  (`Bookmark creation fails to save — form.save() removed from new() view`, blocker)
- `s-c66w-6e333e5327f4` — Edge cases, failed, 38 steps, 5 findings
- `s-c66w-3de0de611e07` — Navigation and stubs, failed, 39 steps, 5 findings
- `s-c66w-7699f7b22a16` — State and reliability, failed, 32 steps, 3 findings

After the capture, Linkding was restored to its intentional bug state (`form.save()` removed
from `new()`) and the target reset on port `50700`, so the demo stays reproducible.

## Claim swaps and optional variants

| If this is true on launch day | Use this instead |
| --- | --- |
| The repo is not public yet | Beat 13: "Replay is live today. Run it on your repo." On-screen: `LIVE TODAY` / `RUN IT ON YOUR REPO TODAY.` |
| It is a private beta or waitlist | Beat 13: "Replay is in early access. Join the list." On-screen: `EARLY ACCESS` / `[URL]`. |
| No public URL yet | End card: `LINK IN POST` in place of the URL. Do not type a dead URL. |
| You want a credential in the intro | Keep Beat 1 as written and add `PREVIOUSLY [CREDENTIAL]` as a second lower-third line at no time cost. To say it aloud, add "Before this, I spent [X] years [building Y]." after "Hey, I'm Roshan." (about 2.5 s; plan a 67.5 s cut or trim whiteboard holds and the end-card hold). |

## Words we do not say

- No "revolutionary," "game-changing," "seamless," "effortless," "AI-powered."
- No "finds every bug," "guarantees correctness," or "replaces QA." Replay checks the invariants
  an agent can observe in a real browser and shows its evidence. "Like your own QA" is the
  promise of proper testing, not a claim to replace the people who own quality.
- No fake numbers. There are no benchmarks in this cut because the MVP does not have a
  defensible public benchmark yet. The demo is the proof.
