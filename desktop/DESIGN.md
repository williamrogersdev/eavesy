# Eavesy: brand and launcher design system

Audience: anyone (human or agent) changing `web/src/components/launcher/*`,
`desktop/launcher-ui/src/hud.tsx` or the tray/app icons. This is the encoded
standard: follow it without a designer present.

Where it lives in code:
- Tokens: `web/src/components/launcher/ui/tokens.css` (imported by
  `desktop/launcher-ui/src/styles.css` and `web/src/styles/globals.css`).
- Primitives: `web/src/components/launcher/ui/` (one file per component,
  styles in `ui.css`, barrel `index.ts`).
- Mascot: `web/src/components/launcher/ui/mascot.tsx`; static art
  `desktop/src-tauri/icons/mascot.svg`.
- Icons: `desktop/src-tauri/icons/gen_icon.py` (app icon) and `gen_tray.py`
  (tray template + recording variant).
 If something isn't covered, choose what a small,
warm, slightly odd companion would do. Don't fall back to a generic dev tool.

---

## 1. Point of view

1. **Ambient first.** Most people drive Eavesy by shortcut and rarely click
   it. It should blend into macOS: translucent, quiet, native. It sticks out
   just enough to be found when it's needed. Warmth comes from the palette,
   microcopy and small details, not from loud visuals. During normal use
   nothing bounces, pulses for attention or pops up. The mascot gets more
   room to be expressive only in empty states and onboarding.
2. **A notebook, not a dashboard.** Eavesy sits on your Mac and writes
   things down for you. Every surface should feel like a well-kept notebook:
   warm paper, navy ink, one marigold brand colour, one coral light. Screens
   shouldn't feel like empty containers. The product records, so nothing in
   the look or the words should hint at spying: no "snoop", no case files,
   no trench coats.
3. **You can always see when it's listening.** The mascot tips its hat up
   only while the mic is live, and its coral lens shows only while recording. In every other state its eyes
   are calm, closed or looking elsewhere. The character *is* the privacy
   indicator, so an animation must never suggest listening when the mic is
   off. Coral (`--ev-rec`) is used **only** for "the mic or screen is recording
   right now".
4. **Capture never interrupts you.** Starting or stopping a capture never
   moves, resizes or replaces what you were looking at. Dictation lives in
   the HUD. The panel shows at most one row that changes in place (see §6).
5. **Local first, and it says so.** Recordings live in `~/Eavesy` on this Mac
   and the copy says that plainly. Signing in adds transcripts, summaries and
   sync. Skipping sign-in is never framed as a lesser option.
6. **Protect the strange.** The fedora, the eyes peeking under the brim, the
   magnifying glass that comes out to record: keep these. If a review says
   "simplify the mascot into a circle", the answer is no.

## 2. Voice and microcopy

Two voices, and they never mix:

- **Interface voice** (labels, buttons, errors, settings): plain, direct,
  sentence case. It doesn't apologize, use exclamation marks or say "we".
- **Eavesy's voice** (only inside a mascot speech bubble: onboarding, empty
  states, the first-run tip): first person, short, warm and a bit wry. One
  bubble holds at most two sentences. Never use it in errors.

Rules:
- Name things the way people do: "voice note", "screenshot", "meeting",
  "clipboard". Never "capture source", "session", "pipeline".
- Status verbs: **Listening** (mic live), **Writing it down** (transcribing),
  **Pasted** / **Copied** / **Saved** (done). An action keeps its name
  through the flow: the button "Paste at cursor" produces the toast "Pasted".
- Each error says what happened, why, and offers one button that fixes it.
- Write keys as glyphs in `<Kbd>`: `fn`, `⌘V`, `⌘⇧Space`. Never "Fn / Globe
  tap".
- Use the ellipsis "…" only for something actually in progress.

| Where | Before | After |
|---|---|---|
| Empty history (bubble) | Record a voice note, take a screenshot, or press ⌘V to keep text or an image here. | **"It's quiet up here. Hold `fn` and talk, or drop something in below."** The bubble tail points at the composer. |
| Ask bar placeholder | Paste, drop a file, or jot a note… | Ask Eavesy, or jot a note… |
| Meeting tooltip | Also record computer audio, for calls and meetings | Records both sides of a call |
| Empty search | (none) | No captures match "invoice". |
| Mic permission hint | Needed for voice notes and dictation. | Lets Eavesy hear you while you hold `fn`. It only listens while its ears are up. |
| Mic permission, onboarding bubble | (none) | "I'll need to borrow your ears. Only while you hold `fn`, promise." |
| Accessibility (paste) | (none) | Lets Eavesy type the transcript where your cursor is. |
| Screen Recording | (none) | For screenshots, screen videos and meeting audio. You can turn it on later. |
| No speech detected | No speech detected. | Didn't hear any words in this one. The audio is still saved. |
| Transcribe failed | Couldn't transcribe this one. The audio is saved. | Transcription failed. The audio is saved. **[Try again]** |
| Not signed in row | Saved on this Mac. Sign in to get the transcript. | Saved on this Mac. **[Sign in]** to get a transcript. |
| Fn button | Use Fn / Globe tap | Use `fn` (tap to talk) |
| Fn conflict | (none) | Your Mac uses `fn` for emoji right now. In Keyboard settings, set "Press 🌐 key to" → "Do Nothing". **[Open Keyboard settings]** |
| Start failure | Could not start recording | Couldn't start recording: microphone access is off. **[Open Microphone settings]** |
| Screenshot failure | Could not take the screenshot | Screenshot didn't work: Screen Recording access is off. **[Open settings]** |
| Hotkey error | Include ⌘ or ⌃ in the shortcut. | Add ⌘ or ⌃ so it won't clash with typing. |
| Sign-in button | Sign in with browser | Sign in at eavesy.com |
| Sign-in waiting | Finish in your browser… | Waiting for you in the browser… |
| Skip sign-in | Skip for now | (none in setup: signing in is the way in) |
| HUD transcribing | Transcribing… | Writing it down… |
| Copy toast | Transcript copied | Copied |
| Panel title | Capture history | (no title: the date groups are the structure) |

## 3. The mascot: Eavesy

**Form.** A small marigold bean in a navy fedora. Two plain navy oval eyes
peek out under the brim. The hat has a paper-white band and a pinched crown. While a capture is
recording it raises a magnifying glass whose lens is the coral recording
light. There are no limbs, antennae, mechanical parts or screens for a face,
and no mouth: it says everything with its eyes and its hat. It's a creature,
not a robot.

Geometry (viewBox `0 0 64 64`, see `icons/mascot.svg` / `ui/mascot.tsx`):
- Head: ellipse (32, 41) rx 21 ry 17.
- Hat: brim ellipse (32, 27) rx 30 ry 5; crown `M13.5 27C13.8 16.5 19.5 8.5 26.5 8.5Q32 11.5 37.5 8.5C44.5 8.5 50.2 16.5 50.5 27Z`; band rect 10,20 44×4.6 clipped to the crown. The hat moves as one piece.
- Eyes: ellipses at (25, 42) / (39, 42), rx 3.8 ry 5.4.
- Lens (recording only): handle (53, 56)→(59, 63), rim r 7.6 and coral glass r 5 at (49.5, 51.5).

**Detail levels** (the `size` prop picks one automatically):
- ≥ 40px: everything (ground shadow, hat band, "z"/"?" marks).
- 20–39px: no ground shadow or marks.
- ≤ 19px (tray, inline badges): hat + head + eyes; in mono, hat + eyes only. Recording shows a coral dot instead of the lens.

**States**

| state | pose | motion |
|---|---|---|
| `idle` | hat level, eyes open | blinks about every 6–9s (two out-of-step cycles, so it never feels looped). From 40px it also glances to one side and the other every 13s. Timers start each move; nothing loops while it rests. |
| `listening` | hat tipped up off the brow, eyes wide | hat lifts `2u + level × 4u` and tilts −3°, body bobs `−2.5u × level`, 80ms linear transition (follows the mic level live, no keyframes) |
| `thinking` | eyes drift up | eyes glance slowly side to side (3s) |
| `happy` | `^ ^` eyes | eyes close into arcs and the body lifts 1.5u once (360ms). No hop, no sparkle under 40px. Back to idle after 1.4s. |
| `confused` | head tilted −6°, hat cocked, one eye larger, "?" (≥40px only) | tilt eases in over 260ms, then holds still |
| `sleeping` | closed eyes, hat pulled down | slow 5s breathing, "z" floats out every 3s |

Mapping: mic live → `listening` (the only state with the hat up). Recording
→ `recording` prop on (the only time the coral lens shows). Transcribing
→ `thinking`. Paste or copy succeeded → `happy` (one shot). Error or no speech
→ `confused`. Signed out with nothing to do → `idle`. 10 minutes without
input, or the mic disabled → `sleeping`.

**Presence budget:** In everyday chrome (HUD, title bar, tray, rows), the
mascot is ≤ 20px, monochrome-calm and changes pose without fanfare. Only
empty states (72px) and onboarding (96px) get the full figure plus bubbles. It
never animates to ask for attention.

**Where it appears**
- **HUD:** never. The floating control is unbranded so it can sit on a
  shared screen or in a recorded meeting without advertising itself.
- **Title bar:** never. The name is enough there, and a face in every
  window's chrome starts to feel watched. The mascot belongs to empty states
  and onboarding.
- **Empty states:** 72px with a speech bubble.
- **Onboarding guide:** 96px. It walks you through each step and changes
  state with it (see §6).
- **Tray (template image, 18pt):** fedora + two eyes under the brim.
  Recording uses a non-template variant: the same glyph in a mid-tone plus
  one coral dot. Paused/mic off uses closed-eye dashes. It is never a
  microphone.
- **App icon:** cream `#FBF8F1` squircle with the mascot at 78% scale,
  lens raised. Body `#F2B233`, hat `#16213F`, band `#FBF8F1`, lens `#FF5A3C`. The static
  brand mark (app icon, favicon `web/public/icon.svg`, OG image) is the one
  place the coral shows without a recording. Anything live, the `Mascot`
  component included, shows it only while recording.
- **Wordmark:** "Eavesy" in navy ink beside the mascot.
- **Toasts:** 16px happy/confused glyph before the text.

**Not allowed:** a mascot that talks during errors, that pops up uninvited
mid-task (Clippy's mistake), any state that suggests listening with the mic
off, or blinking faster than every 3s.

## 4. Tokens

These live in `web/src/components/launcher/ui/tokens.css`, shared by the
desktop launcher UI and the web launcher scope. `--ev-*` replaces `--lr-*`. During migration, keep the
alias block so old classes still work.

```css
.launcher-scope, .ev {
  /* surfaces: warm paper, not white */
  --ev-paper:      #FBF8F1;  /* panel background */
  --ev-well:       #F1EDE2;  /* sunken: search, toolbar shelf, kbd */
  --ev-raised:     #FFFEFA;  /* menus, popovers, thumbnails frame */
  --ev-line:       #E4DFD2;  /* hairlines */
  --ev-line-strong:#D0C9B8;
  /* ink: deep navy, never #000 */
  --ev-ink:        #16213F;
  --ev-ink-2:      #505A75;  /* secondary text */
  --ev-ink-3:      #666D85;  /* placeholders, timestamps */
  /* brand: marigold, for fills only (primary buttons, switches, the mascot).
     On paper it is about 1.8:1, so it is never text, a hairline or a small mark. */
  --ev-brand:       #F2B233;
  --ev-brand-hover: #E5A31C;
  --ev-brand-soft:  #FBEBC4;
  --ev-on-brand:    #16213F;  /* text and icons on a marigold fill */
  /* coat: the navy that carries links, focus, selection, checkboxes and dots */
  --ev-coat:       #16213F;
  --ev-coat-hover: #0B1330;
  --ev-coat-soft:  #E9E5D8;  /* selection wash: neutral, so it never reads as a warning */
  --ev-on-coat:    #FBF8F1;
  --ev-manila:      #E2B866;  /* highlights. Never text */
  --ev-manila-shade:#C99A45;
  --ev-manila-soft: #F6E8CC;  /* highlight wash, search hits */
  --ev-manila-ink:  #6E4A12;  /* text on manila-soft */
  --ev-mascot-body:#F2B233; --ev-mascot-hat:#16213F; --ev-mascot-band:#FBF8F1; --ev-mascot-eye:#16213F;
  /* kinds: index-tab inks, one per kind of capture (dark values in tokens.css) */
  --ev-voice:   #2A5CB8;  --ev-voice-soft:   #E3EBFA;  /* voice notes, dictation */
  --ev-meeting: #7A4BB5;  --ev-meeting-soft: #ECE4F7;  /* meetings */
  --ev-screen:  #0A6772;  --ev-screen-soft:  #DCF0F1;  /* screenshots, videos */
  --ev-note:    #7A4A2A;  --ev-note-soft:    #F1E2D6;  /* notes: brown, never the brand marigold */
  /* meaning */
  --ev-rec:        #FF5A3C;  /* the coral light: RECORDING ONLY. Same as web --signal */
  --ev-rec-soft:   #FFE3DA;
  --ev-leaf:       #267A4F;  /* granted / done */
  --ev-leaf-soft:  #DDF1E5;
  --ev-warn-ink:   #9A5B00;  /* errors use warn, not coral: coral means recording */
  --ev-warn-soft:  #FFF0D6;
  /* Dark glass for overlays that sit on screen content (marker, agent cards):
     the same in both modes. The pill has its own colours (see HUD). */
  --ev-hud:        rgb(22 19 18 / 0.97);
  --ev-hud-line:   rgb(255 240 220 / 0.14);
  --ev-hud-ink:    #F6EFE4;
  --ev-hud-ink-2:  rgb(246 239 228 / 0.62);

  --ev-focus: 0 0 0 2px var(--ev-paper), 0 0 0 4px var(--ev-coat);
  --ev-focus-field: 0 0 0 1px var(--ev-ink-3), 0 0 0 4px color-mix(in srgb, var(--ev-ink-3) 18%, transparent);
}
@media (prefers-color-scheme: dark) { .launcher-scope, .ev { /* after hours */
  --ev-paper:      #111830;  /* night blue, never a black slab */
  --ev-well:       #18203C;  /* lighter than paper: raised, not sunken */
  --ev-raised:     #1E2848;
  --ev-line:       #2C3759;
  --ev-line-strong:#3D4A73;
  --ev-ink:        #EEF0F7;
  --ev-ink-2:      #A7AECB;
  --ev-ink-3:      #8A93B3;
  --ev-brand:       #F5C04E;
  --ev-brand-hover: #FFD06A;
  --ev-brand-soft:  #40371A;
  --ev-on-brand:    #16213F;
  --ev-coat:       #EEF0F7;  /* in the dark the coat turns to paper white */
  --ev-coat-hover: #FFFFFF;
  --ev-coat-soft:  #263058;
  --ev-on-coat:    #111830;
  --ev-manila:      #F0C879;
  --ev-manila-shade:#D9AB55;
  --ev-manila-soft: #3A3320;
  --ev-manila-ink:  #F5D9A0;
  --ev-mascot-body:#F5C04E; --ev-mascot-hat:#7186C9; --ev-mascot-band:#EEF0F7; --ev-mascot-eye:#16213F;
  --ev-rec:        #FF6A4D;
  --ev-rec-soft:   #3D2030;
  --ev-leaf:       #6FCF97;
  --ev-leaf-soft:  #173A2C;
  --ev-warn-ink:   #FFC870;
  --ev-warn-soft:  #432F1C;
}}
/* migration aliases: delete once no class references them */
.launcher-scope {
  --lr-brand: var(--ev-rec);            /* only where it meant "recording" */
  --lr-hover: color-mix(in srgb, var(--ev-ink) 6%, transparent);
  --lr-selected: var(--ev-coat-soft);
  --lr-brand-soft: var(--ev-rec-soft);
  --lr-surface: var(--ev-paper);
}
```
The panel keeps the macOS vibrancy blur (`backdrop-filter: blur(28px)
saturate(170%)`) with `--ev-paper` at 88% on top. It reads as native glass,
just warm. Warmth must not depend on the wallpaper. The native material is
`Popover`, which follows the system appearance; the always-dark `HudWindow`
material is for the pill only (under paper it turned the panel into a black
slab).

**Colour says what a thing is.** Paper and ink carry the text; colour is
kept for the index tabs. Each kind of capture has one ink (voice blue, meeting
violet, screen teal, note brown) and wears it in three places only: the small
tab that holds a row's icon and its kind label, the dot on its filter chip
(the chip fills with the soft tint while chosen), and the rule beside a
meeting's details. Settings files its sections in four groups (Recording, Your
words, Connected, This app) that borrow the same four inks for their icon
tiles; the open section's tile is filled. A kind ink never marks a state:
coral is still only "recording now", leaf "granted", warn "needs attention".
Body text stays ink; primary buttons and switches are the marigold brand
fill with navy on it; links, focus rings, checkboxes and small marks are coat.

A meeting row leads with the meeting's name and its summary's overview;
decisions and action items sit behind one line, the transcript behind
another, and the name opens the meeting on eavesy.com.

**One surface, one mascot, one live signal.** (From
[assistant.md](../docs/plans/assistant.md), Visual rules.)
- The panel's chrome has no mascot. While a capture runs, the live row is
  the one place that says so.
- A live capture shows in the panel as the **live card**: the pill carried
  in, in the pill colours with the coral light, the label, the time,
  Stop, and the same number of lines the pill shows (newest in full ink,
  older in `--ev-hud-ink-2`). Nothing shrinks to one line.
- Opening the panel fades it in over the pill (the native animator, about
  240 ms) while the pill stays underneath and is ordered out once the panel
  covers it, so nothing cuts.
- Keycaps don't decorate idle controls: shortcuts live in tooltips, and a
  keycap shows only where it teaches something (onboarding, the empty state,
  a row's Return-to-paste).
- Each kind of control has one look, so nothing reads as something else:
  raised tiles start something, borderless pills narrow the list, and the
  bar at the bottom is where you write. The title bar names the two places,
  Library and Ask Eavesy; the library is home, and the conversation opens in
  its place with a "‹ Library" way back.

**Type.** `--ev-font-round: ui-rounded, "SF Pro Rounded", "Nunito", system-ui, sans-serif`
for the voice of the Mac app: headings, date groups, buttons, chips, mascot
bubbles, kbd. The public website is set in Geist instead (`marketing.css`);
pictures of the app on it keep the rounded face (`.ev-app-type`). `--ev-font-text: -apple-system, BlinkMacSystemFont, system-ui, sans-serif`
for transcripts and long text (SF Pro reads better at length). Numbers use
`font-variant-numeric: tabular-nums`. Don't use monospace anywhere in the UI.

| token | size/line | weight | use |
|---|---|---|---|
| `--ev-t-title` | 19/24 round | 700 | onboarding step title |
| `--ev-t-head` | 15/20 round | 650 | section/view title |
| `--ev-t-body` | 13.5/20 text | 400 | transcripts, notes |
| `--ev-t-ui` | 13/18 round | 550 | buttons, rows, chips |
| `--ev-t-small` | 11.5/16 round | 500 | meta, timestamps, hints |
| `--ev-t-group` | 12/16 round | 700 | day group headers ("Today"), ink-2, sentence case |

**Radii:** radius grows with the container. `--ev-r-kbd: 5px`,
`--ev-r-ctl: 9px` (buttons, inputs, chips use pill `999px`), `--ev-r-media: 8px`,
`--ev-r-pop: 12px`, `--ev-r-panel: 16px`, `--ev-r-hud: 999px` (bars); the HUD
pill itself is r20, r22 when wide.

**Elevation** (always navy-tinted, never neutral grey):
`--ev-e-1: 0 1px 0 rgb(22 33 63 / .05)` (pressed-in well, inset),
`--ev-e-2: 0 1px 2px rgb(22 33 63 / .08), 0 4px 14px -6px rgb(22 33 63 / .18)` (menus, thumbnails),
`--ev-e-3: 0 0 0 .5px rgb(22 33 63 / .14), 0 24px 60px -22px rgb(22 33 63 / .45)` (panel, HUD).
In dark mode, multiply the alpha by 2 and add `inset 0 1px 0 rgb(255 240 220 / .06)`.

**Spacing:** 4-pt grid. `--ev-s-1: 4px`, `-2: 8px`, `-3: 12px`, `-4: 16px`,
`-5: 20px`, `-6: 28px`. Panel gutter is 14px, list rows use 10px vertical
padding, and the HUD has 8px internal padding.

**Motion:**
```css
--ev-ease-out: cubic-bezier(.2,.8,.2,1);    /* default */
--ev-ease-spring: cubic-bezier(.34,1.56,.64,1); /* mascot + confirmations only */
--ev-d-press: 90ms; --ev-d-state: 160ms; --ev-d-enter: 240ms; --ev-d-morph: 320ms;
```
Under `prefers-reduced-motion: reduce`: the mascot holds each state's pose
with no blink, bob or hop. Listening still shows the hat lifted at a
fixed 3u, so the privacy signal doesn't depend on motion. Morphs become
120ms cross-fades and nothing slides.

**Iconography:** lucide, 16px, `stroke-width 1.75`, round caps, `--ev-ink-2`.
Use filled glyphs only for live states (stop square, play). Kind icons are
fixed: voice `AudioLines`, meeting `Users`, screenshot `Camera`, video
`Clapperboard`, note `StickyNote`, image `Image`. Never use a microphone or
robot glyph to stand for Eavesy itself.

## 5. Layouts (panel 420 × 700, gutter 14)

The panel opens at 420 × 700, tall enough for about three captures, shortened to
clear the edges of a small screen. A size the person drags it to is kept.
It goes no smaller than 420 × 440, where every filter is still readable and one
capture is whole.
`⌘K` shows the picked capture's actions.

```
┌──────────────────────────────────────────────┐
│ ×     (Library) Ask Eavesy       ⧉ Agents  ⚙ │ 46  title bar, drag region
├──────────────────────────────────────────────┤
│ Record to (▭ eavesy auto ▾)                  │ 26  where recordings go
│  Talk   Meeting   Screenshot  Context  Video │ 52  capture buttons, icon over name
│ ┌ ⌕ Search all captures           / ┐ More ▾ │ 34  search, then the other places
│ ☆ (All 6) Voice  Meetings  Screens  Notes    │ 28  filters
│ Today                                         │
│ ▏🎙 Voice note · 0:42             9:41 AM  ⋯ │ time and menu always in one column
│ ▏  "Remind Sam the deck goes out…"           │ clamp 3 lines + "More"
│ ▏▭ Note · Saved by Claude Code    9:12 AM  ⋯ │ a note an agent wrote names it
│ Yesterday …                                   │
│ ┌───────────────────────────────────────────┐│
│ │ +  Write a note                [Save note]││ 40  composer, pinned
│ └───────────────────────────────────────────┘│
└──────────────────────────────────────────────┘
```

The conversation opens in place of everything between the title bar and the
ask bar (the tiles, list bar and history stay mounted underneath, so search,
filter and scroll are kept):

```
│ ×              [m] Eavesy                 ⚙  │ 44  title bar
├──────────────────────────────────────────────┤
│ ‹ Library           (Ask) ◌ Off the record  Clear │ 34  head: way back, mode, record, clear
│                       What did I promise Priya? │ your turn, right
│                         📎 Voice note · 9:41 AM │ captures that went with it
│ Eavesy                                        │
│ Checked your agent sessions · 3 sessions     │ tool steps, ink-3
│ You said you'd send Priya the deck by…       │ its answer
│ ┌card────────────────────────────────────────┐│ cards wait here for a click
│ │ +  Reply to Eavesy…                    🎙 ││ 40  the same ask bar
```

**Title bar (44):** three columns. Left: close (18px circle, `--ev-ink-3`,
hover `--ev-well`, not red) and "Eavesy" in round 13.5/700, with no mascot.
Centre: the Library / Ask Eavesy switch. Right: **Agents** (opens the Agent
sessions window), the Update pill when one is ready,
"Sign in" when signed out, and the gear, a `Menu` holding the account
(name/email and a leaf "Syncing to eavesy.com" dot), Settings ⌘,, Agent sessions, Open
eavesy.com, **Open ~/Eavesy folder** and Sign out. The side columns share
the slack, so the name stays centred until the right side outgrows its half.
While recording, the mascot carries the capture's state; nothing else changes.

**One surface, not two tabs.** Captures are the panel's home. Eavesy is
reached from the ask bar at the bottom, which is always there: type and press
Return, press the mic, click the peek line, or press `⌘J`. The conversation
then takes the space between the title bar and the ask bar. Its head row (34,
hairline below) has a ghost "‹ Library" button on the left (Esc does the
same), then the permission mode chip, Off the record and Clear on the right.
Leaving it never clears it: the peek line in the ask bar shows what Eavesy
said last and, in a manila pill, how many cards wait for a click, so a card
that arrives while you're on the captures is never missed. Opening the panel
keeps whichever you were on; the tray's Recordings item and `/` go back to
the captures.

**Asking about captures.** Each capture with words has an "Ask Eavesy about
this" action (`MessageCircleQuestion`) in its hover strip. It attaches the
capture to the next question: the row turns manila-soft and a manila chip
("Voice note · 9:41 AM ×") sits in the ask bar above the field. Up to three
go with one question. Only what you attach is sent, never the list you're
looking at, and the words are the whole transcript, cut to fit one message
(the chip says "trimmed" when they will be). Your turn in the thread shows
the question with a 📎 line naming what went with it. The mic shows only
while the field is empty, and is off while captures are attached (a spoken
turn can't carry them), while Eavesy is answering, and while a Clear waits. Esc with an empty
field takes the attachments off first. Off the record, nothing can be
attached (Eavesy reads nothing of yours there), and Clear ends that.

**A way back from everywhere.** Whatever takes the library's place has a ghost
"‹ Library" button at its top left, in those words: the conversation, a screen
context, and the Screenshots, Clipboard and Downloads window (which also has a
close button). The Library and Ask Eavesy tabs, `⌘1` and `⌘2` work from all of
the panel's views. Leaving never throws work away: a screen context waits in a
banner on the library with Continue and Discard, and a half-written note stays
in its field. Esc drops a screen context only when nothing was written on it.

**Usable from a picture of it.** People skim, and agents work this panel from
screenshots with a pointer and keys, so what matters is on screen:
- Nothing is reachable only by hovering. Hover may bring a shortcut nearer; the
  same action is in a menu that is always in view.
- Ways to other places and filters are named in words. When names don't fit,
  they go behind one named button, never down to bare icons.
- Targets are at least 24px and stay put: hovering, selecting or saving never
  moves what is beside them.
- What a press did can be seen: the pressed tab or filter, the selected row, the
  search field naming what it covers.
- Every control has a name of its own ("Actions: Weekly design sync"), so two
  rows' menus can be told apart without looking.
`web/test/launcher` checks this by pointing and typing at the panel.

**Capture toolbar:** "Record to" and the project chip (the next recording's
project, `auto` when it follows the app in front), then the capture buttons.
The chip is a destination, never a filter: it sits with the buttons it applies
to, and its menu says it doesn't filter the library. Notes and screenshots
don't use it. In a panel over 600px it moves to the end of the buttons' row.
Buttons are named by purpose, never by audio routing:

| segment | what it does | hint / tooltip |
|---|---|---|
| **Talk** `fn` | Dictation. Mic only, types at your cursor. Runs in the HUD. | "Tap fn and talk. Tap it again to paste where your cursor is." |
| **Meeting** | Records you and the other side of a call (mic + computer audio). Runs in the HUD until stopped, and saves a Meeting row with a summary. | "Records both sides of a call" |
| **Screenshot** | Area capture, saved to history. | (user's shortcut if set) |
| **Context** | The window in front (app, page, selected text, picture) made ready for an agent: add a note, choose what goes in, then copy, paste or save it. | "Capture app, text, and window for AI agents" |
| **Video** | Screen recording with mic. | (user's shortcut if set) |

Every tile is visually equal: no lead button and no colour fill. Hover
darkens the surface a touch and strengthens the line. While a capture runs,
the label row goes and the tiles become the live bar in place: a 28px head
row (status, elapsed time, cancel and Stop) over up to four lines of the
newest words, on the pill colours. Starting and writing use the same bar without Stop.
There is no second listening card or expandable text box above search. The
bar's height follows its lines, not the 90px of label and tiles it replaces,
so the list bar and history shift when a capture starts, as its words come
in, and when it ends.
Meeting means mic + computer audio, and Talk means mic only.

**History:**
- Search and filters: search has its own row, always open, and its placeholder
  names what it covers ("Search all captures", "Search notes"). Under it a
  star for favorites and the kinds (All, Voice, Meetings, Screens, Notes): 28px,
  12.5px type, all in view at 420px; the chosen one filled, with its count.
  Clicking the chosen one again goes back to All. `/` focuses search, and so
  does opening the panel. Typing searches after a 60ms pause; a line above the
  results says "Searching for …" (the last rows dim), then how many it found.
  Return runs the search at once and never opens a result you did not pick:
  ↓ and ↑ pick, Return then opens, and typing again lets go of the pick.
  Matches are highlighted with `--ev-manila-soft` and
  `--ev-manila-ink`.
- Day groups: "Today", "Yesterday", weekday, then "Mar 4". A sticky header
  over 92% paper.
- Rows: no cards, no thread, no discs. A row has no box of its own: a
  hairline under it, and a 5% ink wash only under the pointer or the
  keyboard's selection. The words are the row: they start at the row's left
  edge, full width. Above them a quiet meta line in ink-3: the kind's icon
  in its ink with no tile behind it, kind label (round 12/600), duration
  (tabular), the other device or "Saved by" and the agent's name, and on the
  right the time ("Updated 8:31 PM" on a note added to since it was made) and a ⋯ menu, always in view and in one column down the list.
  The menu holds every action. Ask, Open, copy and Rewrite also show over the
  line, left of the time, while the row is under the pointer, selected or
  focused; they take no room when they don't.
- The capture buttons and the kind filters are plain rows too: no tile or
  pill outline at rest, a wash on hover, a soft fill on the chosen filter.
- Places: Screenshots, Clipboard and Downloads open in their own window. The
  library links to all three beside search: by name when there is room, else in
  one "More" menu.
- Long text: clamp at 3 lines with a fade to paper. "More" toggles, in
  round 11.5 coat.
- Thumbnails: take the image's own width (no letterbox), max-height 148, r8,
  e-2, and a 1px `--ev-line` inner frame so white screenshots don't bleed
  into paper. Video shows a duration badge bottom-left in HUD glass.
- Hover/focus actions: Paste at cursor (only while another version is
  shown), Copy, **Rewrite**, ⋯ (Edit transcript, Play audio, Show in Finder,
  Move to Trash). 26px IconButtons and a small ghost text button on a
  raised r9 strip with e-2, fading in over 160ms. They're always visible on
  the keyboard-focused row and while a row's tray is open.
- **Rewrite tray** (pulled, never shown unasked): Rewrite opens a row of
  26px chips under the words: Original, Professional, Friendly, Concise, a
  1px rule, **For AI** (a toggle that works with any tone; text only, no
  robot), then Translate. Unlike the HUD drawer's tone row, these are
  versions of one capture, not the setting. Each version is
  made from the saved words, never from another rewrite, is kept for the
  session, and is never saved over the transcript. Copy and Paste use the
  version on screen. While one is being made the words dim and "Rewriting…"
  shows at the tray's end; a failure says why in warn ink and leaves the
  words as they were. Past 20,000 characters tones say "Too long to rewrite
  here"; For AI falls back to the cloud's agent transcript when there is
  one. Clicking Rewrite again closes the tray and goes back to the original.
- Empty: 72px idle mascot plus a speech bubble (raised, r12) whose **tail
  points down to the composer**: "It's quiet up here. Hold `fn` and talk, or
  drop something in below." Search and chips are hidden while history is
  empty.

**Transcript corrections:** "Edit transcript" lives in a capture's More menu,
not below every transcript. It opens a focused dialog with the full transcript,
a scrollable text area, Cancel, and Save changes (⌘Enter). Escape closes an
unchanged draft; unsaved changes require an explicit Discard. Failed saves keep
the draft open. Saved text updates in history immediately. Audio is unchanged.

**Ask bar (the Composer with `onAsk`; pinned bottom, replaces the footer).**
This is the one obvious place to put things in, and to ask Eavesy.
- Shape: a well field, r12, 40px fixed resting height, 10px from the panel
  edges. Contents: a leading 28px IconButton `+` (Paperclip on hover, opens a
  file picker), placeholder "Ask Eavesy, or jot a note…" (round 13, ink-3;
  "Reply to Eavesy…" in the conversation, "Ask about this capture…" with one
  attached), and a trailing mic (Talk to Eavesy, its shortcut in the tooltip).
  Once there's text the mic gives way to two buttons that name where the words
  go: the one Return presses in coat (primary), the other quiet (⌘Return). In a
  panel under 340px the quiet one keeps only its icon.
- Above the field, one optional row spans the bar: the attached capture chips,
  or (on the captures) the peek line from the conversation.
- **Where Return sends it** (`enterGoes`): typed words ask Eavesy, and
  ⌘Return saves them as a **Note** row instead. Words that came from the
  clipboard (⌘V routed in, or pasted into the field) save as a note on
  Return, and ⌘Return asks: the clipboard can hold anything, so it never goes
  to the model on Return alone. In the conversation Return always asks, since
  you're replying. Shift+Return adds a line. Esc with words in the field steps out
  of it and keeps them; on an empty
  field it takes attached captures off, then leaves the conversation, then
  closes the panel. A long paste shows its first three lines and its size, with
  Edit, so what will be saved can be read first. After a note saves, the field
  empties, any search or filter that would hide it is cleared, the new row is
  scrolled to and selected, and a quiet "Saved" appears in the
  placeholder for 1.2s. Asking empties the field at once and opens the
  conversation; if Eavesy can't take it (still answering), the words and the
  attached captures come back.
- **Routing:** ⌘V anywhere in the panel (outside another text field) goes to
  the ask bar. Search has the keyboard when the panel opens, so it looks at what
  is pasted: files and images save, several lines or more than 100 characters go
  to the ask bar, and anything shorter is searched for. Words in search can
  always be kept with "Save … as a note" above the results, or ⌘Return. Files and images save immediately. Text lands
  in the field as a draft so you can edit it first. Typing a printable key
  with nothing focused doesn't steal into the bar (that would surprise
  people). `/` goes to the captures and opens search, `N` focuses the bar, and
  `⌘J` opens or leaves the conversation (from the bar too).
- **Height stability:** the list's scroll area has `padding-bottom: 64px`
  (40 + gaps) so the last row is never hidden, and the composer floats over a
  12px paper fade. When a draft grows past one line, the composer **grows
  upward over the list** to a maximum of 4 lines (≈ 104px), gains `--ev-e-2`
  and scrolls internally after that. The list never moves or reflows. Its
  bottom padding updates only when nothing is animating, so there's no jump.
- **Drop target:** dragging a file anywhere over the panel doesn't cover the
  list. The composer expands upward to 96px (240ms, `--ev-ease-out`) into a
  dashed 2px coat outline on coat-soft at 60%, with a 28px listening mascot
  (no red dot) and "Drop to save". The list stays visible behind it and
  dims to 85%. Leaving the panel collapses it back. Dropping plays a one-shot
  `happy` in the composer, and the new row changes in at the top.
- Focus: `--ev-focus-field` on the raised well. The placeholder dims and the `+`
  icon turns coat.
- Accessibility: `role="textbox" aria-multiline="true"`,
  `aria-label="Ask Eavesy or write a note; paste or drop a file to save it"`, and the drop state is
  announced via `aria-live="polite"` ("Drop to save").

**Shortcut row (Settings + onboarding):** label (13 ui) and hint (11.5 ink-2)
on the left, `Kbd` group on the right (each key 22px high, well fill, 1px
line-strong bottom border so it looks like a key cap, round 12). Clicking the
row enters recording mode: the keys become a dashed coat outline reading
"Press keys…", the mascot (16px) is listening, and Esc cancels.

**Settings:** a separate, resizable native window (840 × 680, minimum 640 ×
480), independent of the capture panel and HUD. It uses the same tokens as the
rest of the app: a well-tinted sidebar (the open section is a raised paper tab
with a manila notch), cream index cards on paper (one level, never nested),
and marigold primary actions and switches. Dark mode uses the plain dark tokens;
there is no extra manila mixing. Manila stays a highlight (the notch, step
numbers, tags). All of it lives in `preferences.css`; coral stays for
recording only.

The sidebar has five pages. A page with several sections shows them as tabs
under its heading, **one section at a time**, and the heading's line says what
the open one is for: Shortcuts; Recording (Capture, Meetings, Pill, Dictation,
Transcription); Words (Dictionary, Prompts, Projects); AI and agents
(Connections, Agent sessions, Assistant, Clean up); Account (Account,
Permissions). Every change saves as it is made, and the sidebar says so: there
is no Save button.

What keeps a section easy to read:

- One setting per row: a short name, one sentence that says what it does for
  you, one control. No file names, protocol names or limits in that sentence.
- A setting lives in one place. Don't repeat it, or its opposite, elsewhere.
- What most people need comes first. Lists and options few people open go in a
  `Fold` (a row with a count that opens in place). How something works goes in
  a closed "How it works" under it.
- Something waiting for an answer is never inside a fold.
- One marigold button per card at most. In a list, every button is outlined.
- In a narrow window a wide choice drops under its name; it never squeezes it.

- **Dictation:** your default tone and "Write it as a prompt for AI agents",
  with a worked example (one sentence said aloud, and what is typed). Below,
  the projects that set their own style, each linking to its page. On the
  Mac, **While you talk** holds **Type as I talk** (off by default): settled
  words are typed at the cursor as they're heard (never the fast preview's
  guesses), and when you stop the finished words replace them in one paste.
  Typing stops for good once you type in that spot or move the caret, and
  pauses while another field has the keyboard. A field Eavesy can't read back
  gets the words at the end, as usual.
- **Meetings:** recording calls automatically, Google Calendar, who captures a
  call (this Mac, a notetaker or both), and the next day's meetings.
- **Transcription:** the languages you speak, and the model that writes notes.
- **Dictionary:** Words (vocabulary chips: type, paste a list, × to remove) and
  Replacements ("heard as → type instead": add one, **Add many** to paste a
  list, click a row to edit, × to remove with Undo). Fixes made to a
  transcript are added to Replacements.
- **Projects:** a three-step "how projects work", then the list. A project page
  has About, "Picked automatically when you're in…" (the app or window title
  words, defaulting to its name), Words, and Dictation style, whose options read
  "Your default (…)" and show the same example.
- **Assistant:** what it may do without asking, then its model (your own API
  keys are folded: Claude is built in), how it talks, Memory, Rules, Activity.
- **Permissions:** a one-line summary, then every macOS permission with its
  state and Allow/Open Settings, then Run setup again. Nothing is hidden
  behind "everything is on".

Preserve drafts when switching sections. Show errors beside the affected
controls. Use reduced-motion behavior. The capture panel and pill retain their
geometry when Settings opens or closes.

**The bar, while an agent needs you (`agents.tsx`, `bar.tsx`, 580 wide, top
centre):** what a Claude Code or Codex session, or another agent, asks. It
should feel like one sentence and its answers, not a form.

- **Look:** white by day, near-black at night, neutral greys, 22px corners, one
  solid round button. No brand colour, badges or boxes inside the box: it floats
  over other people's apps. Coral only while the mic is open.
- **One large sentence** says who wants what ("Claude wants to run a command");
  a question is its own sentence. Above it, small: the session's name (folder,
  branch and app in its tooltip) and how many more wait.
- **Answers are full-width rows,** and one click answers. The first is filled
  until you point at another. Several questions come one at a time. Rows can't
  be pressed for the first 0.6s, so a click meant for the last thing never lands
  on this one.
- **The field at the foot** is always there when words can be an answer: type,
  or press the mic, whose dictation goes here and not to the app you're in.
  Return sends, ⇧Return starts a line. Permission is never given by voice, so
  there the field only says what to do instead.
- **Everything else waits behind ⋯:** Later, Say it again, Answer in the app. ×
  takes it off the bar.
- **What would run is always shown in full** under the sentence, scrolling when
  it's long, or it can't be allowed here.
- A speaker mark by the name says Eavesy said it aloud; the spoken line is
  written out only when it says something the bar doesn't.

**HUD (floating pill, one fixed size per phase).** A pill in its own colour
(Settings → Pill), not vibrancy glass. Unless a colour is chosen it follows
the appearance: paper with navy ink by day, navy by night; Charcoal, Ink,
Forest, Plum, Slate and Paper are fixed choices. CSS draws its corners so the shadow and the shape always match. Rust picks the
window size from the phase (`hud::size_for`) and sets the native frame once
per phase change, when a receipt's drawer opens (`peek_hud`), or when the
resting bar opens from the mini's dots and folds back (`hud_expand`: the
renderer only asks to open, Rust watches the pointer and folds it). Content never
measures itself or resizes the window, so the pill can't jitter or flip while
words arrive.

| Size | Px | Used for |
|---|---|---|
| mini | 360 × 36 | idle with nothing to say: the inbox line. A pencil, a field that reads "Note, drop, or ask", a mic, **Library** in words, and three dots. Library is always one click away; it steps aside only while you type or an agent is waiting. No mascot and no name. You type straight into it: Enter saves a note, ⌘Enter asks Eavesy, Esc clears it and hands the keyboard back. Text or a file dropped on it is saved; the mic starts Talk; the dots open the bar; a drag on its bare edge moves it. Nothing opens on hover. **When an agent is waiting for you** (a Claude Code session that stopped to ask, or `ask_human` / `send_to_human` from another agent) the same pill becomes its line: a dot, the agent's name and what it says, a **Reply** field and ×. What you type there goes back to that agent (`agents_send`, or `agents_answer` for a remote one); × dismisses it; then the pill is the note field again. It answers with one word in the field ("Saved", "Sent") and never changes size. The bar folds back about half a second after the pointer leaves; a menu open on the bar, a file being dragged in, a stamp or an error keeps it open |
| pill | 360 × 36 (300 × 36 for the compact bar the dots open) | saved, a video being written, a plain "Saved", and a failure short enough for one line ("No speech was heard" in warn, and ×). A longer failure takes `wide` |
| video | 400 × 36 | a screen recording, one row. Before it starts: the count (3, 2, 1, never red), what will be recorded, **Start now** and ×. Live: the light, the time, the mic, **Highlight** (manila while the highlighter is out, when it reads **Done**), the number of highlights, Cancel and Stop. An error takes Highlight's place for a few seconds |
| clip | 380 × 36 | a saved screen recording: **Saved · preparing**, then **Ready** with its length and highlights (or **Partly ready**), Open, Copy, collapse and ×. It stays until it is ready; Copy pressed early copies when it is |
| bar | 360 × 36 | recording and writing with live words off (the default): the light, the time, the voice bars, the write chip, Cancel and a quiet Stop (a tinted chip that turns red under the pointer: the light already says it is live, and Talk is stopped with its key). A meeting records here too: the light, the time, **Meeting**, Cancel, a chevron and Stop. The chevron opens the transcript, Overview and Ask under the row (`hud_meeting_open`), where the screenshot and hide buttons live; every meeting starts folded |
| options | bar or wide width × 256 | a dictation being recorded with its options open: the six ways it is written, then **Type as I talk** |
| wide | 400 × 62 + 20 per line | recording and writing with 1, 2 or 4 lines of live words, failed, a save that wasn't typed (**Not typed** and why) |
| receipt | 360 × 36 | a finished dictation with "Show the words when it's done" off, or **Not pasted** |
| result | 400 × 176 | a finished dictation's drawer: the words that went out, editable, and the tone row (the dictation setting: the write chip, then Translate). Opens by itself unless that switch is off; then hovering the receipt opens it |
| shot | 360 × 172 | a screenshot, with its thumbnail |

**One pill from rest to result.** The control rests 360 wide and stays 360
wide while it records, writes and shows the receipt, so nothing jumps sideways
when Talk starts or ends; only what opens under its row (live words, a result,
a meeting's transcript) makes it larger. **The command bar** (548 × 46, or the
300 × 36 compact pill, whichever Settings → Pill chose) is only what the dots
open at rest: **Library** (a house and its name) at the left, the capture menu, search, and
Screenshots, Clipboard and Downloads at the right. A capture never happens in
it. Only the
middle changes between phases, and only it fades. Open on a result shows that
capture in the panel, not wherever the panel was left.

**The compact pill** at rest reads, left to right: **Open Library** (a house, then a
hairline), **Talk** with its shortcut, Meeting, Screenshot, Video, Clipboard, bare room, and
**×**. Open Library is the sure way into the panel; a click on the bare room
opens it too, and a drag there moves the control. It leads the pill so a
near miss never lands on ×. The other states at this size (Saved, a video
being written) show their status and × only. The pill is one width whatever
the Talk shortcut is: a shortcut that would leave under 12px of bare room
wraps under Talk, where the button's own box clips it out of sight, and is
named in Talk's tooltip instead. Talk always has at least 98px, more than its
icon and label need, so only the shortcut is ever hidden.

**Everything about the pill is set on one page, Settings → Pill**: when it
shows, its colour, how see-through it is, what it shows while you talk, what
it does when a dictation is done, and where it sits. A change applies at
once, even mid-recording: Rust refits the window and the HUD hears
`hud:look`.

- **Show the pill** (`set_hud_visibility`): **Always**; **While recording**
  (off screen at rest, the same as closing it with ×); or **Never**, for
  recording from shortcuts and the menu bar with nothing on screen. Never
  still brings the pill up for what needs an answer or went wrong: a meeting
  about to be recorded, a failure, and words that could not be pasted.
- **Colour** (`set_hud_style`): Charcoal (the default), Ink, Forest, Plum,
  Slate, or Paper, which turns the control light with dark ink. Each is one
  `--ctl-bg`; everything drawn on the pill is `--ctl-fg` at some strength, so
  a colour is never set on a single part. Red is still only the live mic.
- **Transparency**: Solid, A little see-through, See-through (64%, the
  default: neutral smoked glass, enough for 4.5:1 text over white), Very
  see-through, Barely there (30%). Below the default the words can be hard
  to read over a bright window; that is the user's trade to make. A hairline
  edge, no coral ring, and no native glass, for the corner reason above. An
  open menu is nearly solid whatever the level, and a screen recording's
  controls stay solid.
- **Live words** (`set_hud_look`): Off (the bar, the default), 1, 2, 4 or 8
  lines; 8 keeps the most of what was said in view, and scrolls.
- **Show the words when it's done**, and **Type as I talk**.

**Faster live words**, on by default, shows words about a second sooner from
a fast preview recognizer until the accurate one catches up; it applies from
the next recording.

```
 ╭──────────────────────────────────────────────────╮
 │ ● 1:18  ▁▃▅▂▁                           [■ Stop] │ 40, r20
 │ …Thursday and ask Sam for the deck before        │ ticker, newest at the right
 ╰──────────────────────────────────────────────────╯
```
There is no mascot or logo on the control: it opens Eavesy from a click on
its surface. The five voice bars follow the mic level. The coral dot, the
coral ring (solid look only) and the coral Stop are the only red, and only
while the mic is live. Live words, when on, are in a quieter ink (62%) on a slightly stronger fill so they don't pull the eye while you talk; clicking in to
fix one brings it to full ink. The ticker is one line of 12.5/18 text, clipped from
the start with a soft left fade so the newest words stay in view. Before the
first word it shows the hint ("Go ahead, I'm listening", plus the paste shortcut).

After stop the top row reads "Writing it down…" and the ticker shimmers. The
control keeps its colour the whole way: stopping never turns it into another
object. A dictation ends as a **receipt**, the pill with a stamp that lands
with a short spring: **Pasted · 16 words** (leaf), **Copied** with "⌘V to
paste" (manila) or **Not pasted** (warn, with an Allow button for
Accessibility). With **Show the words when it's done** on (the default),
Pasted and Copied open straight into the **drawer**, so the words can be
fixed or rewritten without hunting for them; Not pasted stays a pill with
its Allow. With it off, the pill alone carries the stamp, and resting the
pointer on it for 250ms (not on a button) opens the drawer.

The drawer holds the words that went out, editable in place, beside Copy,
**–** (collapse to the pill) and **×** (hide the control until it is
reopened from the menu bar). Under the words, the **tone row** is the
dictation setting itself (Settings → Dictation), not a one-off: the **write
chip**, which names the choice in force (Exactly as said · As spoken ·
Professional · Friendly · Concise · AI prompt) and, at the row's end,
**Translate**. The chip opens the choices in the control's own look, where
the words are, two to a row, with a tick on the one in force; never a native
pop-up, which reads as another app's menu on a dark pill. The same chip sits
on the recording bar, where the choices open under the controls, one to a
row with what each does, above **Type as I talk**; the window grows to hold
them and gives the room back when one is picked. The row shows the tone in force for the words (the server tells
the app with them; a project's own tone counts, and the saved choice stands
in when the server didn't say). Changing it keeps the choice first, for
every dictation to come, on the account or on the project when the tone was
the project's own, then rewrites this dictation to match; a choice that
can't be kept isn't made at all, and the row goes back. Each rewrite starts
from the words as pasted, so tones never compound, and picking the tone
they went out in goes back to them without asking the server. When the
model didn't apply the tone (a short dictation, a failed rewrite, words
corrected live, offline) the row still shows the setting, but the words
count as plain, so any change rewrites them from there. The rewrite
replaces the pasted words in the app only while they are still there
exactly as pasted and that field still has the keyboard; otherwise it is
copied, and the stamp says **Updated** or **Copied**. A rewrite is saved as
the transcript but never taught to the dictionary, and typing over it makes
the typed words the new starting point while the row keeps its choice. When
the server can't rewrite it (the model fails, or the rewrite strays from
what was said) the stamp area says "Kept for next time, but this one
couldn't be rewritten" and the words stay. It never claims **Updated** for
the plain cleanup.

**Translate** opens a language finder in place of the words: a search box
that has the keyboard, then the languages as chips, the ones last used
first (kept on this Mac), so someone who goes back and forth between two
languages finds theirs in one click. Typing narrows them (names that start
with it first, a code like "pt" exactly); arrows move, Enter picks the
first, Esc closes it and leaves the drawer. Picking one translates the words
and they go where the words went, like a tone: replaced in the app while
they're still there as pasted, otherwise copied; saved as the transcript,
never taught to the dictionary. Each language starts from the words before
any translation, so they never compound, and **Original** (first while
there is one to go back to) puts them back without asking the server. The
button and the stamp name the language the words are in. Typing over them
or changing the tone makes those the new starting point. A translation that
fails says why in the stamp area and leaves the words as they were. The drawer reads
a long dictation from its start, fades its last line while more is below,
and its stamp counts the words; past 20,000 characters the tone row gives
way to "Too long to change the tone here" and **Open in Eavesy**, which the
⤢ button in the top row also does for any dictation. Screenshots stamp **Snapped** above the
thumbnail; saves stamp **Saved**. A dictation that was saved but not typed
(signed out, or the words came too late) never stamps a plain Saved: it
stamps **Not typed** in warn, with the reason on the line below. Failures
read "Didn't catch that" in warn, never coral. When one of the control's own
actions fails (Stop, a tone, Copy), it says so in plain words where the phase
shows its status (the voice bars, "Writing it down", the stamp) and every
control stays; the next tone click clears a tone's error. A receipt goes
back to the pill after 1.6s (Pasted) or 6s (Copied), whatever the pointer
does; Not pasted stays until Accessibility is allowed or it's collapsed.
Otherwise the HUD collapses to the pill 3.5s (pill), 6s (a failure, or Not
typed) or 30s (drawer) after the result, 2.5s after the pointer leaves it
(10s for the drawer, which is often left to read or click something
else), or on Esc.
It stays while the pointer is over it
(up to 30s after it last moves, and 2 min at most from when it came over),
while you edit, while the language finder is open, while a tone or
translation is being written, and while a correction is saving. Stopping a recording hands the keyboard back to the app you were in
before anything is pasted, even if you were editing the live words, so the
paste (or your own ⌘V after Copied) never lands in Eavesy's own box. Leaving
the drawer's editor (Esc, a click elsewhere in the control, a tone, Copy)
hands it back too, so the next keystroke goes to that app again. A HUD
low on the screen keeps its bottom edge when it grows, so it never moves away
from where it was.

When a correction reaches the dictionary (typed in the result, or fixed in
the app the words were pasted into), the control says which word for 4s with
a leaf stamp, **✓ Added "Kubernetes"** (+N for more): in place of Pasted on
the result, or as the whole pill when idle. A correction that could not be
saved stamps **Not saved to dictionary** in warn.

### Clipboard and screenshot history

One panel, two views: what you copied, and your screenshots. It opens from
the pill's Clipboard button, the menu bar, or a shortcut for each view
(`⌥⇧V` clipboard, `⌥⇧S` screenshots; both change in Settings → Shortcuts).
760 × 500, on the display the pointer is on, a little above the middle.
Paper, like the launcher; no coral. Source: `desktop/launcher-ui/src/clipboard.tsx`,
`desktop/src-tauri/src/clipboard.rs`.

- **Top**: a search field that always has the keyboard, and a Clipboard |
  Screenshots segmented control. `tab` switches views.
- **Clipboard**: on the left, one row per thing copied (kind icon, first
  line), under day headings, newest first. On the right, the whole thing, then
  where it was copied from, when and how often, and its size.
- **Screenshots**: a three-column grid of thumbnails with their time.
- **Footer**: what the keys do on the left, then **Copy** (`⌘↵`) and the main
  action, **Paste to <app>** (`↵`), naming the app the panel opened over.

Arrows move, `↵` pastes into the app you were in, `⌘↵` or `⌘C` only copies,
`⌘⌫` removes a clipboard row, `esc` clears the search and then closes. A click
selects, a double click pastes, and a click outside closes it. The shortcut
again closes it; the other view's shortcut switches to that view. Clipboard
history never leaves the Mac: 1,000 items, 90 days, and nothing a password
manager marks as private.

### Next meeting in the menu bar

A second menu bar item, beside Eavesy's glyph, names the next meeting from
the synced calendars (every connected account, merged by
`/api/calendar-events`): **William & Ben | Numeral Intro • in 11m**. Code:
`desktop/src-tauri/src/meeting_bar.rs`, card in
`desktop/launcher-ui/src/meeting.tsx` and
`web/src/components/launcher/meeting-details.tsx`.

- **When it shows:** from 30 minutes before a meeting starts until it ends.
  With two in that window, the nearest start wins. Signed out, no calendar
  connected, or nothing coming up: the item is gone, not a "No meetings"
  placeholder (ambient first).
- **What it says:** the title, then `in 11m` (whole minutes, rounded up),
  then `now` from the start. While Eavesy's glyph shows its recording dot it
  says `recording`; both change in the same refresh (the open card too), so
  they don't drift apart.
  The text is always system ink. Coral stays on the recording glyph alone.
- **Titles** over 32 characters are cut at a word and end in "…". When
  cutting at the last space would keep fewer than half of those characters
  (one long word, say), it's cut mid-word instead. The tooltip and the card carry the whole title.
- **Click:** a paper card (not the HUD's dark glass) opens under the item,
  like a calendar popover: title, time, up to five people ("and 3 more"),
  the join link's host with **Join**, and the meeting's record switch,
  labelled **Record on this Mac**. It closes on Esc or a click elsewhere.
  "All upcoming meetings" opens Settings → Meetings, which uses the same
  switch.
- **Copy:** it only ever talks about recording on this Mac. Never suggest
  that anything joins the call for you. **Join** only opens the meeting's
  link in your browser, so you join it yourself; keep that the one word for it.

### The search window (Spotlight)

One bar: you search in it, type to Eavesy in it and talk to Eavesy in it.
⌘Space opens it; the floating bar's "Search, capture, or ask…" opens it; Talk
to Eavesy opens it already listening; the Quick note shortcut opens it as a
note. It finds Eavesy's actions, your captures (searched in the local store,
transcripts included), apps and files.

**Look:** the bar you answer agents in (`.ag-card`, §5), with something below
it. White or near-black, neutral greys, one solid round button: the mic, or
Send once a follow-up is typed. No brand colour, because it floats over other
people's apps. The mic turns red only while it listens.

**Asking:** the answer grows below the bar, in place, and nothing else
opens. The window is as tall as what it says, up to the size you gave it, and
gets that size back with the search. Its top edge never moves.

While Eavesy works, one line under the answer says what it's doing ("Notes:
Press “New Note”"), with **Stop** at its right. It's the panel's own line
(`WorkingNow`), and steps in your apps fold into one line you can open. If
Eavesy starts before you're done talking, the line shows under your words.

It shows your last question, what Eavesy did, its answer, and any card that
waits for your click; "Whole conversation" in the footer opens the rest in the
panel. Eavesy's mode, memory and rules can't be changed here. While you talk,
your words show where the answer will. If the window is closed, or showing
something else, by the time a spoken question is answered, the pill shows the
answer; the two never show it at once.

**Everything else** (Capture, Find, Prepare a request, Rework some text,
What's new, Setup) is in the footer's More menu, so the bar stays a bar.

Order: a recording in progress (Enter stops it), then Ask or save when the
text reads as a question (ends in "?" or has four or more words), then the
top hit, Eavesy actions, your captures, Ask or save otherwise, apps, files,
the web. Enter asks only when Ask Eavesy is the highlighted row: a word or
two, or a pasted note, is never sent by Enter alone.

Keys:

| Key | Does |
| --- | --- |
| ↑ / ↓ (⌃P / ⌃N) | Move through results; headings are skipped |
| Enter | Run the selected result; ⌘Enter pastes it where it applies |
| Tab | Open the selected result's actions (same as ⌘K) |
| Tab or ⇧Tab in actions, Esc | Back to the search box |
| Esc | Clear the search, then close. A quick note closes at once and keeps its words for the next one |
| ⌘, | Settings |
| Enter, while asking | Send, or finish talking |
| Esc, while asking | Throw away what you're saying, then clear what's typed, then close |

Focus stays in the search box; results are a listbox it points to
(`aria-activedescendant`), so result rows are never Tab stops.

## 6. Capture lifecycle: height-stable and without view switches

Starting or stopping a capture **must not** swap the panel to a full
recording view, resize the panel or move existing rows. The current tall
"Starting capture…" view with a big "Stop & save" button is removed from
the default flow.

1. **Start** (hotkey, Talk, Meeting, or HUD): the HUD owns the session and
   turns red once the mic is live, with a quiet start sound (Settings →
   Sounds). With live words on, its ticker echoes the words as they are
   heard, in the quieter ink (the listening hint until the first one), and
   stays through "Writing it down…"; by default it is just the bar. The panel
   is untouched if it's closed. If it's open, the **capture toolbar becomes
   the live bar**: the one place the panel says it is recording. Nothing is
   added to the list, so nothing below it moves.
2. **Live bar:** an 18px listening mascot with the recording indicator,
   "Listening · 0:07" (or "Meeting · 12:40"), the newest words clipped from
   the start, and the panel's only red control, Stop. It replaces the shelf
   at the same height and never expands.
3. **Stop:** the stop sound plays and the HUD reads "Writing it down…" the
   moment the key is pressed, before the paste target is looked up. The live
   bar shows the same, without Stop.
4. **Done:** the finished capture grows into the top of "Today" and the
   toolbar comes back. The HUD stamps "Pasted" (or "Copied", "Saved") over
   the words that went out, at the same size it had while recording.
5. **Failure / no speech:** the warn-coloured line with its fix button. The
   HUD shows `confused` and "Didn't catch that".
6. **The full recording view** is reachable only on purpose: "Open live
   view" in the HUD menu. It isn't used for
   dictation.

Implementation notes: animate height with a measured
`grid-template-rows: 0fr → 1fr` wrapper, never `display` toggles.
Keep scroll anchored (`overflow-anchor: auto`). If the user has scrolled
down, insert above without moving their view and show a "1 new" coat pill
at the top.

## 7. Onboarding (in the panel)

Four numbered steps, three on a computer with no AI agents. Setup gets a roomier panel (540×600, clamped to the
screen) and gives the person's own panel size back when it ends. The head is
a 44px mascot with the step dots and the step's name; below it a title, one
line of lead, and the step's content. The footer always has the one primary
action on the right and Back on the left. No speech bubble: the title and
lead say it once.

1. **Sign in** (`idle`, `thinking` while waiting): the first screen introduces
   Eavesy before it asks for anything. An 88px mascot, "Hi, I'm Eavesy", three
   things it does, in words that need no explaining, and a note that the same
   page creates an account. [Sign in at eavesy.com]. Under it, a quiet "Use without
   an account" link, never a second button: the account is what makes Eavesy
   useful, but the Mac app works without one. Taking it asks for Speech
   Recognition too, and setup carries on from there if Eavesy has to reopen.
   Waiting: "Approve this Mac in your browser", Cancel and "Waiting for you in
   the browser…". Once the browser approves, setup moves on by itself.
2. **Permissions**: Microphone (required), Accessibility (paste at cursor),
   Input Monitoring only when a shortcut uses `fn`. Anything else is asked for
   when it's first used. A row is titled by what it lets Eavesy do ("Type and
   click for you"), with macOS's name for it small beside that; Settings leads
   with macOS's name. Each row has a status disc, a one-line hint and Allow,
   which becomes Open Settings after a denial. One button is filled at a time:
   the next one to press. While something is still off, the footer says "Skip
   the rest".
   macOS renamed the Accessibility list in 27.0 and 27.3 (`ControlList` in
   permissions.rs), so its name is never written out in the UI. From 27.3 macOS
   shows no prompt for it and takes no drag: Allow opens the list, and the card
   beside System Settings numbers the clicks. Someone who picked "Choose Apps"
   is told that's why Eavesy can't type everywhere, and how to undo it.
   When a permission needs Eavesy to reopen, setup carries on from here. Rows update live; each grant plays a one-shot `happy`. Opening
   System Settings moves the panel aside and drops it to the normal window
   level while Settings is open, so it never covers the switch being turned
   on. Continue needs the microphone.
3. **Agents** (Mac only, and only when some are installed): the same rows as
   Settings, Connections, with one button that sets them all up. The footer
   says "Not now" until they're connected, then Continue.
4. **You're ready**: how to Talk in one line, an optional practice field, and
   the Talk shortcut row (to fix a clash). [Start using Eavesy] is always
   enabled: trying it is never required.

## 8. Primitives (`web/src/components/launcher/ui/`)

| component | props |
|---|---|
| `Button` | `variant: 'primary' \| 'ghost' \| 'quiet' \| 'danger-rec'`, `size: 'sm' (26) \| 'md' (32)`, `icon?: LucideIcon`, `kbd?: string`, `loading?: boolean`, plus native button props. Press = scale .97 over 90ms. |
| `IconButton` | `label: string` (required, used as aria-label and tooltip), `icon`, `size: 24 \| 28`, `tone?: 'default' \| 'rec'`, `pressed?: boolean` |
| `Switch` | `checked`, `onCheckedChange`, `label`, `hint?`. 30×18 track; off is line-strong, on is coat; thumb is raised. Thumb travel 160ms with a spring ease. |
| `Composer` | `onSaveNote(text)`, `onFiles(files)`, `placeholder?`, `maxLines?: number` (4), `dragActive: boolean` (set by a panel-level drag listener); for the ask bar also `onAsk(text)`, `askAlways?`, `askBlocked?: string`, `top?` (a row above the field) and `tools?` (the mic). Fixed 40px resting height, grows upward and overlays. |
| `ToolbarSegment` | `icon`, `label`, `hint?: string` (tooltip), `kbd?: string`, `active?: boolean` (renders Stop + elapsed), `dimmed?: boolean` |
| `Select<T>` (settings rows) | `value: T`, `onChange`, `options: {value: T, label: string}[]`, `label`. A 26px native pop-up with an up-down chevron. |
| `Segmented<T>` | `value: T`, `onChange`, `options: {value: T, label: string, icon?}[]`, `size: 'sm' \| 'md'`. Well track, raised thumb that slides (240ms). |
| `Menu` | `trigger: ReactNode`, `items: ({label, icon?, kbd?, onSelect, tone?: 'default' \| 'warn'} \| 'separator')[]`, `align: 'start' \| 'end'`. Raised, r12, e-2, 4px padding, 28px items, full keyboard nav. |
| `Card` | `title?`, `children`, `inset?: boolean`. Settings groups only. |
| `Fold` (settings rows) | `label`, `hint?`, `value?` (what's inside, like "3 notes"), `defaultOpen?`, `children`. A `<details>` row with a chevron. |
| `Kbd` | `keys: string \| string[]` (e.g. `['⌘','⇧','Space']`), `size: 'sm' \| 'md'`, `tone?: 'well' \| 'hud'` |
| `Chip` | `selected`, `onClick`, `count?`, `icon?` |
| `Mascot` | `state: 'idle' \| 'listening' \| 'thinking' \| 'happy' \| 'confused' \| 'sleeping'`, `level?: number` (0–1), `size?: number` (default 64), `recording?: boolean` (red peak dot), `detail?: 'auto' \| 'full' \| 'mini'`, `title?: string` (when present: role img, otherwise aria-hidden). Implementation: `ui/mascot.tsx`. |
| `Bubble` | `children`, `tail: 'left' \| 'top'`. Raised, r12, e-2, round font 13/18. |
| `StatusDisc` | `status: 'granted' \| 'pending' \| 'denied' \| 'checking'` |

Every interactive primitive uses `box-shadow: var(--ev-focus)` on
`:focus-visible` and has a minimum 24px hit target. Text fields (search, the
composers) use the quieter `--ev-focus-field`, a 1px ink-3 hairline with a
soft glow: the caret already shows where you are, and a 2px cream ring there
read as a box drawn round the field.

### Reading a voice note

Open a note to read it in a content-sized dialog. Keep playback and search
above the scrolling text. Only show jumps with real timing. The active passage
uses the voice colour. Back stops the note. Keep player in history explicitly
moves playback into the persistent transport above the list. Editing reuses
the correction dialog and returns to the reader. Pin and favorite actions
live in More, with a star beside the filters for favorites.
