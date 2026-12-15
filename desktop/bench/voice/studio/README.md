# Studio · Eavesy Voice demo

Open [index.html](index.html) locally to see the edited project. Disable
[changes.css](changes.css) in developer tools to see the original sidebar.

The request came from a synthetic Samantha clip transcribed by Parakeet
TDT 0.6B v3. [The transcript](transcript.txt) preserves the recognizer’s
punctuation and lowercase “settings”. The captions follow the spoken script.
The Eavesy launcher’s Show & Tell review ran in preview mode
with a screenshot of Studio and a sample design note. Selecting the note
added the 198 px requirement to the [copied request](request.md).
The [sample stylesheet](changes.css) sets the sidebar to 198 px at browser
widths of 800 px and above. [The original layout](base.css) uses a 300 px
desktop sidebar. The replay loads these files from disk. It does not call
Codex or record a live session.

The [video generator](../demo.mjs) replays the edit from those files. It
uses a preset transcript and reference, so it does not measure live Mac
dictation, automatic history retrieval or coding speed. The code frame
shows the lines added to the stylesheet. The before and after frames
come from Chromium with that stylesheet disabled and enabled.

Run `node demo.mjs` from the parent directory with the [benchmark
prerequisites](../README.md). The [browser checks](capture.mjs) compare
mobile screenshots at 390 and 799 CSS pixels byte for byte. At 800 and
1040 pixels they check sidebar width and the gap between Settings and the
bottom edge. The copied request is saved in `out/demo/prompt.txt`.
