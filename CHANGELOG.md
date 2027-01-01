# Changelog

All notable changes to Eavesy are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
uses [semantic versioning](https://semver.org/) for the macOS app.

## [Unreleased]

## [0.28.1] - 2027-01-01 - desktop

After updating, restart Claude Code, Codex and any other agent connected to Eavesy, so that they see the new tools.

### Added

- Mac app: say what you want done and Eavesy does it in your own Mac apps, starting while you're still talking. Click **Do it** on the bar or press ⌥⇧Space. **Stop** ends what it's doing and keeps listening; **End** ends both. It asks before anything that sends, saves, deletes or replaces, and never pays ([#654](https://github.com/williamrogersdev/eavesy/pull/654), [#652](https://github.com/williamrogersdev/eavesy/pull/652), [#676](https://github.com/williamrogersdev/eavesy/pull/676), [#684](https://github.com/williamrogersdev/eavesy/pull/684), [#687](https://github.com/williamrogersdev/eavesy/pull/687))
- Mac app: Eavesy can also double-click, right-click and pick from the menu, drag, press shortcuts and type at the spot you mean ([#701](https://github.com/williamrogersdev/eavesy/pull/701))
- Mac app: when a step is yours, such as a sign-in or a code from your phone, an arrow shows the exact spot, and Eavesy carries on once you've done it ([#653](https://github.com/williamrogersdev/eavesy/pull/653))
- Mac app: Eavesy and your agents can move a password or key from one app to another without seeing it, after you say yes ([#653](https://github.com/williamrogersdev/eavesy/pull/653))
- Mac app: **Connect this Mac** in Settings connects every agent on this Mac at once ([#669](https://github.com/williamrogersdev/eavesy/pull/669))
- Mac app: Eavesy can read and write your projects' notes and log ([#668](https://github.com/williamrogersdev/eavesy/pull/668))
- Mac app: agents on different computers can find and message each other ([#651](https://github.com/williamrogersdev/eavesy/pull/651))
- Mac app: put a screenshot, clip, note or recording on a ticket ([#699](https://github.com/williamrogersdev/eavesy/pull/699))
- Mac app: let Claude projects use your Mac's apps, with a yes for each task ([#642](https://github.com/williamrogersdev/eavesy/pull/642))

### Fixed

- Mac app: the question Eavesy asks before a step always comes up with its buttons in sight, also when it opened another app first ([#705](https://github.com/williamrogersdev/eavesy/pull/705))
- Mac app: start when a script installed it ([#644](https://github.com/williamrogersdev/eavesy/pull/644))
- Mac app: a long note now says where it was cut, so an agent reads on ([#670](https://github.com/williamrogersdev/eavesy/pull/670))

## [0.28.0] - 2026-12-31 - desktop

Built but not published. Its changes are in 0.28.1.

## [0.27.2] - 2026-12-27 - desktop

### Added

- Mac app: let Claude projects use your Mac's apps, with a yes for each task ([#642](https://github.com/williamrogersdev/eavesy/pull/642))

### Fixed

- Mac app: start when a script installed it, and four smaller faults ([#644](https://github.com/williamrogersdev/eavesy/pull/644))
- Mac app: forget a cloud agent's app task once it ends ([#643](https://github.com/williamrogersdev/eavesy/pull/643))

## [0.27.1] - 2026-12-27 - desktop

### Added

- Mac app: connect your AI agents as you set up Eavesy ([#637](https://github.com/williamrogersdev/eavesy/pull/637))
- Mac app: let one yes cover a whole app task, and reach more of each app ([#623](https://github.com/williamrogersdev/eavesy/pull/623))
- Mac app: let a cloud agent check that your Mac is awake ([#634](https://github.com/williamrogersdev/eavesy/pull/634))
- Mac app: ask Eavesy in the search bar and read the answer there ([#632](https://github.com/williamrogersdev/eavesy/pull/632))
- Mac app: one bar where agents ask, calmer Settings, and an easier first run ([#627](https://github.com/williamrogersdev/eavesy/pull/627))
- Mac app: let agents share tasks and pick them up again ([#610](https://github.com/williamrogersdev/eavesy/pull/610))
- Mac app: easier panel navigation, and one running note per topic for agents ([#609](https://github.com/williamrogersdev/eavesy/pull/609))

### Fixed

- Mac app: give the keyboard back to the app you were in ([#635](https://github.com/williamrogersdev/eavesy/pull/635))
- Mac app: say truthfully where each agent stands in setup ([#638](https://github.com/williamrogersdev/eavesy/pull/638))
- Mac app: stop crashes and empty recordings when Eavesy is in front ([#633](https://github.com/williamrogersdev/eavesy/pull/633))
- Mac app: send the keyboard back to the app you were in ([#631](https://github.com/williamrogersdev/eavesy/pull/631))

## [0.27.0] - 2026-12-25 - desktop

After updating, restart Claude Code, Codex and any other agent connected to Eavesy. Until then, an agent that was already running may say that Workspace access is off.

### Added

- Mac app: agents on your Mac can use one of your real apps at a time, after you allow it on the card. It needs Workspace access, which is off until you turn it on in Settings → Connections ([#620](https://github.com/williamrogersdev/eavesy/pull/620))
- Mac app: answer Claude Code's permission prompts and questions from the card ([#618](https://github.com/williamrogersdev/eavesy/pull/618))
- Mac app: answer Codex's approvals and send it replies from the card. Turn it on in Settings, then choose "Trust all and continue" once in Codex ([#619](https://github.com/williamrogersdev/eavesy/pull/619))

### Fixed

- Mac app: allowing Eavesy to control other apps opens the right list on macOS 27.3, where Apple moved it. This hasn't been tried on a Mac running 27.3 yet ([#625](https://github.com/williamrogersdev/eavesy/pull/625))
- Mac app: the keyboard goes back to the app you were in after you answer on the card ([#625](https://github.com/williamrogersdev/eavesy/pull/625))
- Mac app: a half-written reply stays when another agent asks something, and an app is freed when its agent leaves ([#624](https://github.com/williamrogersdev/eavesy/pull/624))
- Mac app: agents can only open documents and installed apps. Scripts and web pages are shown in Finder instead ([#628](https://github.com/williamrogersdev/eavesy/pull/628))
- Mac app: agents and search can open Safari, and a newly installed app is found right away ([#629](https://github.com/williamrogersdev/eavesy/pull/629))

## [0.26.2] - 2026-12-19 - desktop

### Added

- Mac app: one pill from rest to result, with an inbox line for agents ([#605](https://github.com/williamrogersdev/eavesy/pull/605))

### Fixed

- Mac app: fold the bar when the capsule is painted, not after a fixed wait ([#606](https://github.com/williamrogersdev/eavesy/pull/606))
- Mac app: unmarked resting capsule, no hover-open, and a flat library list ([#604](https://github.com/williamrogersdev/eavesy/pull/604))

## [0.26.1] - 2026-12-18 - desktop

### Added

- Mac app: rest the control as a tiny pill that opens into the bar on hover ([#601](https://github.com/williamrogersdev/eavesy/pull/601))
- Mac app: connect background workspaces, notes and shared memory across clients ([#599](https://github.com/williamrogersdev/eavesy/pull/599))
- Mac app: let agents observe and continue reviewed browser tasks ([#598](https://github.com/williamrogersdev/eavesy/pull/598))

## [0.26.0] - 2026-12-17 - desktop

### Added

- Mac app: monitor and control approved cloud work from the Mac menu bar ([#596](https://github.com/williamrogersdev/eavesy/pull/596))
- Mac app: prepare cloud research and documents from a paired Mac ([#595](https://github.com/williamrogersdev/eavesy/pull/595))
- Mac app: route explicit voice and text workspace commands directly to Do ([#594](https://github.com/williamrogersdev/eavesy/pull/594))
- Mac app: queue isolated workspace tasks from voice and chat ([#593](https://github.com/williamrogersdev/eavesy/pull/593))
- Mac app: offer an opt-in workspace-only connection for local agents ([#578](https://github.com/williamrogersdev/eavesy/pull/578))
- Mac app: delegate reviewed agent tasks to a dedicated virtual Mac ([#577](https://github.com/williamrogersdev/eavesy/pull/577))
- Mac app: send Do drafts to a dedicated virtual Mac ([#569](https://github.com/williamrogersdev/eavesy/pull/569))
- Mac app: run reviewed browser workspaces in the background and accept local MCP proposals ([#568](https://github.com/williamrogersdev/eavesy/pull/568))

### Fixed

- Mac app: drain guest output asynchronously and bound shutdown ([#571](https://github.com/williamrogersdev/eavesy/pull/571))

## [0.25.1] - 2026-12-17 - desktop

The same app as 0.25.0, which was built but never reached Mac users: its
publish step could not get a macOS runner. Linux users already have 0.25.0.
Mac users moving up from 0.24.1 get all of this:

### Added

- Mac app: mark a note whose edit the server refused as "Not synced" ([#563](https://github.com/williamrogersdev/eavesy/pull/563))
- Mac app: design and agent rework, with note sync safety fixes: edits to notes saved by agents now reach the server, and an older Mac edit no longer erases an agent's later append ([#555](https://github.com/williamrogersdev/eavesy/pull/555))
- Mac app: restore approved code spellings in Developer dictation ([#550](https://github.com/williamrogersdev/eavesy/pull/550))

### Changed

- Mac app: wake dictation on final captions and skip idle focus waits ([#549](https://github.com/williamrogersdev/eavesy/pull/549))

### Fixed

- Release: publish the macOS release on macos-15 runners ([#582](https://github.com/williamrogersdev/eavesy/pull/582))
- Mac app: preserve leading identifier case during local dictation cleanup ([#553](https://github.com/williamrogersdev/eavesy/pull/553))
- Mac app: reuse Developer spellings when preserving live field edits ([#551](https://github.com/williamrogersdev/eavesy/pull/551))
- Mac app: preserve intent across spoken object and quantity corrections ([#548](https://github.com/williamrogersdev/eavesy/pull/548))
- Mac app: measure short Clean holds through field observation ([#547](https://github.com/williamrogersdev/eavesy/pull/547))

## [0.25.0] - 2026-12-16 - desktop (Linux only; Mac in 0.25.1)

0.24.2 was tagged but never published, so its changes ship here too.

### Added

- Mac app: mark a note whose edit the server refused as "Not synced" ([#563](https://github.com/williamrogersdev/eavesy/pull/563))
- Mac app: design and agent rework, with note sync safety fixes: edits to notes saved by agents now reach the server, and an older Mac edit no longer erases an agent's later append ([#555](https://github.com/williamrogersdev/eavesy/pull/555))
- Mac app: restore approved code spellings in Developer dictation ([#550](https://github.com/williamrogersdev/eavesy/pull/550))

### Changed

- Mac app: wake dictation on final captions and skip idle focus waits ([#549](https://github.com/williamrogersdev/eavesy/pull/549))

### Fixed

- Mac app: preserve leading identifier case during local dictation cleanup ([#553](https://github.com/williamrogersdev/eavesy/pull/553))
- Mac app: reuse Developer spellings when preserving live field edits ([#551](https://github.com/williamrogersdev/eavesy/pull/551))
- Mac app: preserve intent across spoken object and quantity corrections ([#548](https://github.com/williamrogersdev/eavesy/pull/548))
- Mac app: measure short Clean holds through field observation ([#547](https://github.com/williamrogersdev/eavesy/pull/547))

## [0.24.2] - 2026-12-16 - desktop (not published; see 0.25.0)

### Added

- Mac app: design and agent rework, with note sync safety fixes ([#555](https://github.com/williamrogersdev/eavesy/pull/555))
- Mac app: restore approved code spellings in Developer dictation ([#550](https://github.com/williamrogersdev/eavesy/pull/550))

### Changed

- Mac app: wake dictation on final captions and skip idle focus waits ([#549](https://github.com/williamrogersdev/eavesy/pull/549))

### Fixed

- Mac app: preserve leading identifier case during local dictation cleanup ([#553](https://github.com/williamrogersdev/eavesy/pull/553))
- Mac app: reuse Developer spellings when preserving live field edits ([#551](https://github.com/williamrogersdev/eavesy/pull/551))
- Mac app: preserve intent across spoken object and quantity corrections ([#548](https://github.com/williamrogersdev/eavesy/pull/548))
- Mac app: measure short Clean holds through field observation ([#547](https://github.com/williamrogersdev/eavesy/pull/547))

## [0.24.1] - 2026-12-15 - desktop

### Changed

- Eavesy Do checks website navigation before loading pages, supports redirects
  between a site and its www address, and checks for one empty toolbar search
  field before typing ([#540](https://github.com/williamrogersdev/eavesy/pull/540)).

### Fixed

- Eavesy Voice recognizes spoken corrections across sentence breaks
  ([#543](https://github.com/williamrogersdev/eavesy/pull/543)).

## [0.24.0] - 2026-12-14 - desktop

### Added

- Eavesy Voice in Mac Settings → Recording → Dictation. Keep your current
  typing behavior with Dictate, use Clean, Prompt or Developer for local
  formatting, or review a screenshot and selected library excerpts with
  Show & Tell and Recall. Recording and sync preferences still apply.
  ([#535](https://github.com/williamrogersdev/eavesy/pull/535), [#536](https://github.com/williamrogersdev/eavesy/pull/536), [#537](https://github.com/williamrogersdev/eavesy/pull/537))
- Eavesy Do can now run multiple steps across Mac apps and websites.
  Review the steps and destinations before choosing Run.
  ([#539](https://github.com/williamrogersdev/eavesy/pull/539))

## [0.23.0] - 2026-12-14 - desktop

### Added

- Mac app: control Mac buttons from Eavesy with live highlights and review ([#532](https://github.com/williamrogersdev/eavesy/pull/532))

## [0.22.0] - 2026-12-14 - desktop

- In Talk to Eavesy, ask for a prompt from a copied screenshot and the last
  three voice notes. Choose whether to add those sources locally, then review
  the extracted text before sending it to Ask.

- Use Capture, Find, Ask and Act in the launcher. Review local clipboard text
  and voice notes together, prepare a meeting follow-up, continue a synced
  capture, reuse a local template or export Markdown to Downloads.
- Check setup, diagnostics and what’s new from the launcher. Resize the
  launcher and clipboard panels and reopen them on the current display.

- Find “links from Safari today” or quote a literal search. Shift-Return
  queues items for one paste in plain text, Markdown or formatted paragraphs.
  Undo a removal for ten seconds. On Mac, extract and search image text locally.
- Skip clipboard history while selected apps are frontmost. Rapid app switches
  can affect detection. Disable history for sensitive work.

- Choose a writing style per app and add local spellings. Optionally review repeated edits, adapt message length and correct weekdays by voice.

- Paste the last dictation again with ⌥⇧P. On Mac, ⌃⌥⇧Z removes the unchanged
  insertion from its original field when the app supports it. Both shortcuts
  can be changed in Settings.
- Open a voice note to copy the local draft when insertion failed or was
  uncertain. Removing the recording also removes its recovery draft.
- The recording bar names the destination and flags slow live captions.
  When the default microphone changes, recording follows it. Check for a
  gap if the microphone disconnected.

- Test a saved shortcut in Settings or another app without running its action.
  Settings shows failed registrations, keeps common shortcut warnings visible
  and suggests alternatives for conflicts.
- On Mac, let a specific app keep its own keys or choose another shortcut for
  Eavesy in that app under Settings → Shortcuts → App shortcuts.

## [0.21.0] - 2026-12-12 - desktop

### Added

- Choose Instant, Balanced or Polished in Settings → Recording → Dictation. Instant uses on-device words and local corrections for pasting. Recording sync stays as configured.
- Find words in voice notes, jump to timed passages, adjust playback speed and keep audio playing while browsing. Compare saved originals, edit and copy text from the reader.
- Pin recordings to the top of the library or filter by favorites on this device.
- Check recording storage and save battery by turning off faster previews.

### Changed

- Short notes open in a compact reader. New voice notes keep local phrase times where available. History refreshes fetch up to two pages at once.
- Personal corrections recognize more technical spellings, including dotted product names.

### Fixed

- Closing a note while audio loads cancels playback. A quick pause no longer makes audio appear unavailable.

## [0.20.1] - 2026-12-11 - desktop

### Changed

- Mac and Linux: Library has a dedicated note field. Switch to Ask Eavesy and back without losing either draft.
- Open a voice note or typed note to read it, copy it or play available audio. Back returns to the list.
- The recording toolbar keeps search in place as you speak. Quick Note replaces the Sessions badge on the expanded bar.

### Fixed

- Mac: A bad microphone level at startup could interrupt the first recording and leave an unreadable file.
- Quick Note saves what you type, even during a recording. Return no longer stops the recording or sends your words to Ask.
- Successful pastes dismiss sooner. Use Review to reopen the text. ([#514](https://github.com/williamrogersdev/eavesy/pull/514))

## [0.20.0] - 2026-12-11 - desktop

Withheld during testing. Its changes ship in 0.20.1.

## [0.19.1] - 2026-12-11 - desktop

### Fixed

- Mac and Linux: results leave the bar sooner, and the compact pill opens your clipboard, screenshots and downloads while recording ([#512](https://github.com/williamrogersdev/eavesy/pull/512))

## [0.19.0] - 2026-12-11 - desktop

### Added

- Linux app: Eavesy for Linux, as a .deb and an AppImage ([#508](https://github.com/williamrogersdev/eavesy/pull/508))
- Mac and Linux: one steady bar while recording, and paste to keep a note ([#506](https://github.com/williamrogersdev/eavesy/pull/506))

### Changed

- Mac and Linux: screenshot lists load small thumbnails instead of full pictures ([#509](https://github.com/williamrogersdev/eavesy/pull/509))
- Mac and Linux: keep long recordings smooth, and stop repeating cloud lines ([#505](https://github.com/williamrogersdev/eavesy/pull/505))

### Fixed

- Mac and Linux: show the screenshot on its result, and make time stamps readable ([#507](https://github.com/williamrogersdev/eavesy/pull/507))
- Mac and Linux: prune file state for recordings deleted from disk ([#493](https://github.com/williamrogersdev/eavesy/pull/493))

## [0.18.0] - 2026-12-07 - desktop

### Added

- Mac app: add Downloads view and native file drag-out to clipboard panel ([#503](https://github.com/williamrogersdev/eavesy/pull/503))

## [0.17.0] - 2026-12-06 - desktop

### Added

- Mac app: restyle the search window in Eavesy's own design ([#482](https://github.com/williamrogersdev/eavesy/pull/482))
- Mac app: one search window for actions, captures and asking ([#478](https://github.com/williamrogersdev/eavesy/pull/478))
- Mac app: capture shortcuts, macOS conflict fix, five-page Settings ([#460](https://github.com/williamrogersdev/eavesy/pull/460))
- Mac app: add Spotlight search, local AI MCP, and redesigned Shortcuts UI ([#455](https://github.com/williamrogersdev/eavesy/pull/455))

### Changed

- Mac app: reuse what the sessions poll knows about each process ([#459](https://github.com/williamrogersdev/eavesy/pull/459))
- Mac app: build the clipboard panel and sessions drawer on first use ([#465](https://github.com/williamrogersdev/eavesy/pull/465))
- Mac app: strip symbols from the release binary ([#458](https://github.com/williamrogersdev/eavesy/pull/458))
- Mac app: stop the idle HUD repainting every frame for the mascot blink ([#457](https://github.com/williamrogersdev/eavesy/pull/457))

### Fixed

- Mac app: hold a lazy panel's open until its page listens ([#470](https://github.com/williamrogersdev/eavesy/pull/470))
- Mac app: accurate rollback messages for "Turn off in macOS" ([#467](https://github.com/williamrogersdev/eavesy/pull/467))
- Mac app: undo "Turn off in macOS" when Eavesy can't take the keys ([#463](https://github.com/williamrogersdev/eavesy/pull/463))
- Mac app: safer "Turn off in macOS" and review fixes for #460 ([#462](https://github.com/williamrogersdev/eavesy/pull/462))

## [0.16.0] - 2026-12-05 - desktop

### Added

- Mac app: multi-provider models, API key settings, and upgraded chat composer ([#451](https://github.com/williamrogersdev/eavesy/pull/451))
- Mac app: add Screen Awareness context capture for AI agents ([#447](https://github.com/williamrogersdev/eavesy/pull/447))

### Fixed

- Mac app: make HUD omni-drawer opaque obsidian and sync top/bottom anchoring ([#450](https://github.com/williamrogersdev/eavesy/pull/450))

## [0.15.0] - 2026-12-04 - desktop

### Added

- Mac app: give Eavesy library search, recording summaries and brief recall ([#442](https://github.com/williamrogersdev/eavesy/pull/442))
- Mac app: modernize Omni-Bar, panel UI, and hyper-aware Mac assistant ([#443](https://github.com/williamrogersdev/eavesy/pull/443))

### Fixed

- Mac app: harden Omni-Bar IPC, assistant tool tiers, and overview framing ([#444](https://github.com/williamrogersdev/eavesy/pull/444))

## [0.14.0] - 2026-12-04 - desktop

### Added

- Mac app: redesign floating bar into command bar with sessions overview ([#439](https://github.com/williamrogersdev/eavesy/pull/439))
- Mac app: drag-to-allow card beside System Settings for permissions ([#435](https://github.com/williamrogersdev/eavesy/pull/435))
- Mac app: badge the Dock icon while recording, add bottom corner positions ([#434](https://github.com/williamrogersdev/eavesy/pull/434))
- Mac app: voice snippets and a Fill field shortcut ([#429](https://github.com/williamrogersdev/eavesy/pull/429))

### Fixed

- Mac app: stop the Mac and iPhone waiting when approving sign-in fails ([#430](https://github.com/williamrogersdev/eavesy/pull/430))

## [0.13.0] - 2026-11-18 - desktop

### Added

- Setup starts with signing in, and the step moves on by itself once the browser approves. Then permissions (only the microphone is required), then an optional try. Each step has one title, one line and one main button, in a roomier panel that goes back to your own size afterwards.

### Fixed

- System Settings opened from Eavesy (a permission, or the fn-key fixes) is no longer covered by the panel: it moves aside and lets Settings come to the front while it's open.
- Sign-in errors name the real button, Sign in at eavesy.com, and too many attempts in a row say to wait a minute instead of showing an HTTP code.
- The recording bar's writing menu shows every writing choice.
- The Mac spells Repackify and Eavesy where it used to mishear them.

### Changed

- With the new **Attach transcript** switch on (off by default, under "AI prompt" in the HUD's writing menu and in Settings → Dictation), a dictation rewritten as a prompt for an AI agent carries the full transcript, word for word, in a labelled `<eavesy-transcript>` block below it, wherever it is pasted or copied. A new tone starts from that transcript, so nothing gets lost. The Mac HUD and the capture history say when a message was rewritten.

## [0.12.0] - 2026-11-18 - desktop

### Added

- Mac app: pause and resume a screen recording ([#419](https://github.com/williamrogersdev/eavesy/pull/419))

## [0.11.1] - 2026-11-17 - desktop

### Added

- Mac app: make it obvious when the pill is talking to Eavesy or Claude: "Asking Eavesy" and "Replying to Claude" with their own ring ([#412](https://github.com/williamrogersdev/eavesy/pull/412))
- Mac app: Settings and setup suggest fn for Talk, setup lists Talk to Eavesy, and both talk shortcuts say where your words go ([#413](https://github.com/williamrogersdev/eavesy/pull/413))
- Mac app: anonymous analytics on which talk mode was used, agent reply outcomes and shortcut clashes, so confusing spots show up ([#411](https://github.com/williamrogersdev/eavesy/pull/411))

## [0.11.0] - 2026-11-17 - desktop

### Added

- Mac app: a countdown, a one-row pill and one-gesture highlights for screen recordings ([#408](https://github.com/williamrogersdev/eavesy/pull/408))
- Mac app: cancel the call's echo from the mic in meetings ([#406](https://github.com/williamrogersdev/eavesy/pull/406))

### Fixed

- Mac app: hold the system track back as long as the cleaned mic ([#407](https://github.com/williamrogersdev/eavesy/pull/407))

## [0.10.2] - 2026-11-16 - desktop

### Added

- Mac app: resize the meeting box while it records ([#402](https://github.com/williamrogersdev/eavesy/pull/402))

### Fixed

- Mac app: release the meeting box's size limits when the meeting ends ([#403](https://github.com/williamrogersdev/eavesy/pull/403))
- Mac app: don't show the other side's words twice in a live meeting ([#405](https://github.com/williamrogersdev/eavesy/pull/405))

## [0.10.1] - 2026-11-14 - desktop

### Added

- Mac app: save the conversation and write briefs ([#399](https://github.com/williamrogersdev/eavesy/pull/399))
- Mac app: choose the Claude model for meeting notes and for the assistant ([#388](https://github.com/williamrogersdev/eavesy/pull/388))

## [0.10.0] - 2026-11-13 - desktop

### Added

- Mac app: marigold mascot in icons, share image and emails; design standard ([#394](https://github.com/williamrogersdev/eavesy/pull/394))
- Mac app: marigold and navy palette, navy-hatted mascot, theme-following pill ([#392](https://github.com/williamrogersdev/eavesy/pull/392))
- Mac app: a Pill page in Settings, pill colours and transparency, and a recording bar that fits ([#382](https://github.com/williamrogersdev/eavesy/pull/382))
- Mac app: clipboard and screenshot history panel ([#384](https://github.com/williamrogersdev/eavesy/pull/384))
- Mac app: the meeting's notes so far and typed questions, in its panel ([#387](https://github.com/williamrogersdev/eavesy/pull/387))
- Mac app: say plainly when a meeting is recording, and start one from the pill ([#383](https://github.com/williamrogersdev/eavesy/pull/383))

## [0.9.16] - 2026-11-12 - desktop

### Added

- Mac app: an Open Eavesy button on the resting pill ([#376](https://github.com/williamrogersdev/eavesy/pull/376))

### Fixed

- Mac app: only an empty field counts as emptied, and a delivery is waited for until it ends ([#375](https://github.com/williamrogersdev/eavesy/pull/375))
- Mac app: live typing follows a field that changes under it ([#373](https://github.com/williamrogersdev/eavesy/pull/373))

## [0.9.15] - 2026-11-12 - desktop

### Fixed

- Mac app: shorter waits for the tidied words before a paste ([#371](https://github.com/williamrogersdev/eavesy/pull/371))

## [0.9.14] - 2026-11-11 - desktop

### Added

- Mac app: colour by kind in the panel, and grouped Settings ([#368](https://github.com/williamrogersdev/eavesy/pull/368))
- Mac app: meeting rows show their name and summary, and open the full meeting ([#367](https://github.com/williamrogersdev/eavesy/pull/367))
- Mac app: notes reach your other Macs the moment they are saved ([#366](https://github.com/williamrogersdev/eavesy/pull/366))

## [0.9.13] - 2026-11-10 - desktop

### Added

- Mac app: a shortcut that starts and stops a screen recording ([#363](https://github.com/williamrogersdev/eavesy/pull/363))

### Fixed

- Mac app: Return sends reliably when the finished words take a second try ([#360](https://github.com/williamrogersdev/eavesy/pull/360))
- Mac app: name what was clicked, transcribe during the screenshot pass, and shorten the paste ([#362](https://github.com/williamrogersdev/eavesy/pull/362))

## [0.9.12] - 2026-11-10 - desktop

### Added

- Mac app: build the Rust core for Windows ([#353](https://github.com/williamrogersdev/eavesy/pull/353))

### Fixed

- Mac app: copy waits for the finished recording, and narration is timed by sentence ([#358](https://github.com/williamrogersdev/eavesy/pull/358))
- Mac app: say when a dictation's draft stayed as typed, and add a scorecard ([#356](https://github.com/williamrogersdev/eavesy/pull/356))
- Mac app: Return never sends a live-typed draft before its finished words ([#354](https://github.com/williamrogersdev/eavesy/pull/354))
- Mac app: spell Eavesy right when it's heard as "EV" or "EVZ" ([#345](https://github.com/williamrogersdev/eavesy/pull/345))

## [0.9.11] - 2026-11-09 - desktop

### Added

- Mac app: unbranded, see-through recording control ([#350](https://github.com/williamrogersdev/eavesy/pull/350))

### Fixed

- Mac app: live typing keeps your fixes, picks back up, and ends without a flash ([#351](https://github.com/williamrogersdev/eavesy/pull/351))
- Mac app: let go of a held session the moment you type into it ([#349](https://github.com/williamrogersdev/eavesy/pull/349))

## [0.9.10] - 2026-11-08 - desktop

### Added

- Mac app: Return ends a hands-free dictation and sends the finished words ([#347](https://github.com/williamrogersdev/eavesy/pull/347))
- Mac app: Snapshots of shared screens and screenshots during meetings ([#338](https://github.com/williamrogersdev/eavesy/pull/338))

### Fixed

- Mac app: live typing pastes normally when no typed key landed ([#346](https://github.com/williamrogersdev/eavesy/pull/346))
- Mac app: live typing waits for slow apps; capture control never clips ([#344](https://github.com/williamrogersdev/eavesy/pull/344))
- Mac app: carry notes and note edits over to the user's other Macs ([#342](https://github.com/williamrogersdev/eavesy/pull/342))

## [0.9.9] - 2026-11-05 - desktop

### Added

- Mac app: name the next meeting in the menu bar ([#336](https://github.com/williamrogersdev/eavesy/pull/336))

### Fixed

- Mac app: keep live typing up with speech ([#334](https://github.com/williamrogersdev/eavesy/pull/334))
- Mac app: address review of the menu bar meeting item ([#340](https://github.com/williamrogersdev/eavesy/pull/340))

## [0.9.8] - 2026-11-05 - desktop

### Added

- Mac app: try dictation before signing in, and require Speech when local ([#331](https://github.com/williamrogersdev/eavesy/pull/331))
- Mac app: report which setup step an install reaches ([#321](https://github.com/williamrogersdev/eavesy/pull/321))

### Fixed

- Mac app: make live typing work in Claude's message box ([#330](https://github.com/williamrogersdev/eavesy/pull/330))

## [0.9.7] - 2026-11-05 - desktop

### Fixed

- Mac app: read text fields in Chromium apps so live typing works ([#328](https://github.com/williamrogersdev/eavesy/pull/328))

## [0.9.6] - 2026-11-04 - desktop

### Added

- Mac app: type dictation at the cursor as you talk ([#325](https://github.com/williamrogersdev/eavesy/pull/325))

## [0.9.5] - 2026-11-03 - desktop

### Added

- Mac app: show what agents flagged on the item it's about ([#318](https://github.com/williamrogersdev/eavesy/pull/318))
- Mac app: let agents report typos, unclear text and better prompts ([#317](https://github.com/williamrogersdev/eavesy/pull/317))
- Mac app: one surface with an ask bar instead of Eavesy and Captures tabs ([#314](https://github.com/williamrogersdev/eavesy/pull/314))
- Mac app: offer to record a call when it starts, on by default ([#316](https://github.com/williamrogersdev/eavesy/pull/316))
- Mac app: useful Prompts, precise dictionary suggestions, real Dictation projects ([#312](https://github.com/williamrogersdev/eavesy/pull/312))
- Mac app: link Meeting recordings to the calendar event they fall in ([#310](https://github.com/williamrogersdev/eavesy/pull/310))

### Fixed

- Mac app: answer the review on Connect to Claude Code ([#315](https://github.com/williamrogersdev/eavesy/pull/315))
- Mac app: show the agent card before speaking, and say which session ([#311](https://github.com/williamrogersdev/eavesy/pull/311))
- Mac app: make Connect to Claude Code finish and show Connected ([#313](https://github.com/williamrogersdev/eavesy/pull/313))

## [0.9.4] - 2026-10-28 - desktop

### Added

- Mac app: clear panel layout with always-visible type filters ([#299](https://github.com/williamrogersdev/eavesy/pull/299))
- Mac app: sync notes between Macs ([#298](https://github.com/williamrogersdev/eavesy/pull/298))

### Fixed

- Mac app: keep a transcript correction when its save and rollback both fail ([#301](https://github.com/williamrogersdev/eavesy/pull/301))

## [0.9.3] - 2026-10-28 - desktop

### Added

- Mac app: spell dictionary words with a second on-device recognizer ([#290](https://github.com/williamrogersdev/eavesy/pull/290))

## [0.9.2] - 2026-10-27 - desktop

### Fixed

- Mac app: spell dictionary words on the Mac when polishing can't answer ([#288](https://github.com/williamrogersdev/eavesy/pull/288))
- Mac app: learn fixes made in any text field, not just some ([#287](https://github.com/williamrogersdev/eavesy/pull/287))

## [0.9.1] - 2026-10-27 - desktop

### Added

- Mac app: keep the dictation drawer open longer, and translate from it ([#281](https://github.com/williamrogersdev/eavesy/pull/281))
- Mac app: add Eavesy to Claude Code and sign in from Settings ([#278](https://github.com/williamrogersdev/eavesy/pull/278))
- Mac app: Connections as an apps list, with one-click Google Calendar ([#279](https://github.com/williamrogersdev/eavesy/pull/279))

### Fixed

- Mac app: dictations lose their "like"s and misheard words again ([#282](https://github.com/williamrogersdev/eavesy/pull/282))

## [0.9.0] - 2026-10-26 - desktop

### Added

- Mac app: security checkup with security_status and security_fix ([#272](https://github.com/williamrogersdev/eavesy/pull/272))
- Mac app: drop the JIT and unsigned-memory entitlements ([#269](https://github.com/williamrogersdev/eavesy/pull/269))
- Mac app: cancel a recording without saving it ([#265](https://github.com/williamrogersdev/eavesy/pull/265))
- Mac app: phase 0 hardening — trusted capture engine, private socket folder, pinned update key, cargo audit ([#264](https://github.com/williamrogersdev/eavesy/pull/264))
- Mac app: calmer This Mac with one clean-up action, and a way in from the menus ([#260](https://github.com/williamrogersdev/eavesy/pull/260))
- Mac app: calmer Settings design and a way back to Eavesy ([#263](https://github.com/williamrogersdev/eavesy/pull/263))
- Mac app: Connections page and search in Settings ([#258](https://github.com/williamrogersdev/eavesy/pull/258))

### Fixed

- Mac app: security_fix says "already set", not "already on" ([#275](https://github.com/williamrogersdev/eavesy/pull/275))
- Mac app: a setting that couldn't be read isn't reported as already on ([#274](https://github.com/williamrogersdev/eavesy/pull/274))
- Mac app: turning off automatic login always asks and always clears the password ([#273](https://github.com/williamrogersdev/eavesy/pull/273))
- Mac app: refuse the capture engine when Eavesy can't read its own signature ([#266](https://github.com/williamrogersdev/eavesy/pull/266))

## [0.8.0] - 2026-10-26 - desktop

### Added

- Mac app: fn+key shortcuts, warn when another app holds a shortcut, move Talk to Eavesy off ⌥Space ([#254](https://github.com/williamrogersdev/eavesy/pull/254))
- Mac app: turn This Mac's worktrees into a fast manager ([#251](https://github.com/williamrogersdev/eavesy/pull/251))

### Fixed

- Mac app: keep talking to Eavesy after its first answer ([#252](https://github.com/williamrogersdev/eavesy/pull/252))
- Mac app: paste into the frontmost app when its focus can't be read ([#250](https://github.com/williamrogersdev/eavesy/pull/250))
- Mac app: give gh's PR list longer to arrive after a clean exit ([#255](https://github.com/williamrogersdev/eavesy/pull/255))
- Mac app: worktree sizes survive a filter change, and gh can't hang the PR lookup ([#253](https://github.com/williamrogersdev/eavesy/pull/253))
- Mac app: plainer Projects and Prompts copy, and drop Settings' brown palette ([#249](https://github.com/williamrogersdev/eavesy/pull/249))

## [0.7.1] - 2026-10-25 - desktop

### Added

- Mac app: centre the panel's title, move the project chip, and make search an icon ([#247](https://github.com/williamrogersdev/eavesy/pull/247))

## [0.7.0] - 2026-10-25 - desktop

### Fixed

- Web: pausing or ending the Workers AI credit pilot no longer takes semantic search, translation and transcript repair down with it; only imports and library answers run on the pilot's credits, and a meeting that could not be indexed is now reported instead of silently missing from search ([#213](https://github.com/williamrogersdev/eavesy/pull/213))
- Web: regenerating a brief now names each speaker and uses the project's context, the way the first brief does, and a regenerated meeting is re-indexed for search; a failed meeting you regenerate no longer stays missing from search and the library ([#214](https://github.com/williamrogersdev/eavesy/pull/214))
- Web: editing a transcript line or renaming a speaker now updates search within a few minutes, and a meeting whose lines were all deleted is no longer found by its old words ([#216](https://github.com/williamrogersdev/eavesy/pull/216))
- Notetaker: a bot from the retired Recall.ai service no longer sits "in progress" forever and counts toward your active-bot limit, and a meeting whose bot lost part of the audio now says its transcript has gaps ([#217](https://github.com/williamrogersdev/eavesy/pull/217))
- Mac app sync: an interrupted screenshot upload no longer uses up part of the daily sync allowance ([#218](https://github.com/williamrogersdev/eavesy/pull/218))
- MCP: library answers and searches from an AI client now count toward the same daily limits as the web app ([#218](https://github.com/williamrogersdev/eavesy/pull/218))
- Mac app: the "signed out" notice no longer replaces a dictation you are reading or editing; it shows as a system notification instead ([#219](https://github.com/williamrogersdev/eavesy/pull/219))
- Web: an import abandoned mid-upload is stopped after a day and can be resumed by selecting the file again, and a cancelled import's audio is deleted after a week ([#220](https://github.com/williamrogersdev/eavesy/pull/220))

## [0.6.7] - 2026-10-23 - desktop

### Fixed

- Mac app: a dictation you dismissed no longer pops back open stamped "Pasted" when its cloud transcript arrives; only a dictation still writing its words down moves on, and one with nothing to paste into says "Saved. The words are in History" ([#205](https://github.com/williamrogersdev/eavesy/pull/205))
- Mac app: an error during a recording no longer replaces the control. Stop, Copy, the tone row and the timer stay, the error shows in the status line, and a failed recording collapses on its own like a finished one ([#205](https://github.com/williamrogersdev/eavesy/pull/205))
- Mac app: settings can no longer be lost, or the Mac signed out, by two writes to the settings file racing; a damaged file is kept aside instead of being replaced ([#205](https://github.com/williamrogersdev/eavesy/pull/205))
- Mac app: the panel stops re-drawing every row once a second during a recording, the empty-state mascot no longer flashes before the first page loads, and a denied Screen Recording or Microphone permission shows a banner with an "Open settings" button instead of swapping the whole panel ([#205](https://github.com/williamrogersdev/eavesy/pull/205))
- Mac app: the control stays where you parked it between recordings, the keyboard goes back to the app you were in after editing in the drawer, a slow paste no longer lands minutes later in whatever field has focus, and Copy no longer gets undone by the clipboard restore ([#205](https://github.com/williamrogersdev/eavesy/pull/205))
- Mac app: pressing Stop twice no longer drops the control back to idle while the first stop is still delivering its words, and the "Recording not fully saved" notice says what to do instead of showing engine output ([#206](https://github.com/williamrogersdev/eavesy/pull/206))
- Mac app: sync keeps going when one note edit keeps failing, screenshot uploads no longer hold up everything else, and a damaged sync-state file no longer breaks sync or deletes ([#205](https://github.com/williamrogersdev/eavesy/pull/205))

## [0.6.6] - 2026-10-23 - desktop

### Changed

- Mac app: a finished dictation opens with its words again, editable, with Copy and the tone row, instead of only a "Pasted" stamp. Settings → Recording appearance → "Show the words when it's done" turns it off ([#201](https://github.com/williamrogersdev/eavesy/pull/201))
- Mac app: live words while recording are now off by default, so the control is just the small bar; anyone who already picked a line count keeps it. When on, they are in a quieter ink ([#201](https://github.com/williamrogersdev/eavesy/pull/201))

### Fixed

- Mac app: dictation pastes at your cursor again in Claude, ChatGPT, Slack, Chrome and other web-based apps, instead of falling back to "Copied ⌘V to paste". It pastes whenever the app you started in is still in front ([#202](https://github.com/williamrogersdev/eavesy/pull/202))

## [0.6.5] - 2026-10-22 - desktop

### Added

- Saved prompts: keep the requests you type over and over in Settings → Prompts, paste one from the panel's search with Return, or run it in Claude Code as `/mcp__eavesy__<name>` ([#199](https://github.com/williamrogersdev/eavesy/pull/199))

### Changed

- Web: a Notetaker docs page, and the docs and site now say "no bot" applies to recording from your Mac. Up to 200 notetakers can be in calls at once across all accounts, and a start that finds no room is retried for up to about four minutes before it fails ([#196](https://github.com/williamrogersdev/eavesy/pull/196))

## [0.6.4] - 2026-10-22 - desktop

### Added

- Mac app: screenshots and pasted images now sync between your Macs. A picture taken on one Mac shows up in the others' history, labelled with the device it came from; deleting it on one Mac keeps it deleted there ([#192](https://github.com/williamrogersdev/eavesy/pull/192))
- Mac app: change a dictation's tone (Professional, Friendly, Concise or For agents) right from the dictation drawer ([#193](https://github.com/williamrogersdev/eavesy/pull/193))
- Mac app: rewrite any capture's tone from the history ([#194](https://github.com/williamrogersdev/eavesy/pull/194))

### Changed

- Mac app: a finished dictation ends quietly on the pill with a "Pasted · N words" stamp instead of the result card ([#191](https://github.com/williamrogersdev/eavesy/pull/191))
- Mac app: a calmer capture history: the words are the row, filters live in a Show pop-up inside search, and screenshot thumbnails keep their own shape ([#194](https://github.com/williamrogersdev/eavesy/pull/194))
- Web: the notetaker is now Eavesy's own bot instead of Recall.ai. It joins Google Meet and Teams calls, its transcript fills in live with each participant's name, and the brief lands in your library. Zoom isn't supported yet ([#185](https://github.com/williamrogersdev/eavesy/pull/185), [#186](https://github.com/williamrogersdev/eavesy/pull/186))

## [0.6.3] - 2026-10-22 - desktop

### Fixed

- Mac app: size the capture control before drawing a new phase ([#183](https://github.com/williamrogersdev/eavesy/pull/183))

## [0.6.2] - 2026-10-22 - desktop

### Added

- Mac app: live words show about a second sooner while you talk, with a "Faster live words" switch to turn it off ([#184](https://github.com/williamrogersdev/eavesy/pull/184))
- Web: send a notetaker to a Zoom, Google Meet or Teams call; its transcript, with each participant's name, and the brief land in your library (pilot, needs a Recall.ai key) ([#180](https://github.com/williamrogersdev/eavesy/pull/180))
- Web: opt-in email recaps of finished meetings (TL;DR, decisions, action items, transcript link and optional transcript attachment), sent through Resend with delivery tracking ([#182](https://github.com/williamrogersdev/eavesy/pull/182))

### Fixed

- Mac app: dictation pastes back where you were typing, without the long wait or duplicated text, and drops filler words like "um" and "uh" ([#179](https://github.com/williamrogersdev/eavesy/pull/179))
- Mac app: the "Copied" card no longer stays on screen forever ([#179](https://github.com/williamrogersdev/eavesy/pull/179))
- Mac app: the dictionary stops learning ordinary words, and a silent clip no longer pastes "Thank you" ([#181](https://github.com/williamrogersdev/eavesy/pull/181))

## [0.6.1] - 2026-10-21 - desktop

### Added

- Mac app: warmer Settings window with clearer dictionary, dictation and permissions ([#176](https://github.com/williamrogersdev/eavesy/pull/176))
- Mac app: confirm on the control which word the dictionary learned ([#175](https://github.com/williamrogersdev/eavesy/pull/175))

### Fixed

- Mac app: bring other devices' captures and edits into each Mac ([#174](https://github.com/williamrogersdev/eavesy/pull/174))
- Mac app: prettier result card that closes properly ([#173](https://github.com/williamrogersdev/eavesy/pull/173))

## [0.6.0] - 2026-10-21 - desktop

### Added

- Mac app: tag elements and areas while recording the screen ([#169](https://github.com/williamrogersdev/eavesy/pull/169))
- Mac app: inline translation and dedicated preferences ([#167](https://github.com/williamrogersdev/eavesy/pull/167))

### Fixed

- Mac app: never let a stuck live edit block Stop ([#170](https://github.com/williamrogersdev/eavesy/pull/170))
- Mac app: make transcript editing stable during and after dictation ([#168](https://github.com/williamrogersdev/eavesy/pull/168))

## [0.5.7] - 2026-10-21 - desktop

### Added

- Mac app: cleaner settings, recording preview lines and a see-through control ([#165](https://github.com/williamrogersdev/eavesy/pull/165))
- Mac app: per-project dictation tone and a tabbed settings screen ([#164](https://github.com/williamrogersdev/eavesy/pull/164))

## [0.5.6] - 2026-10-21 - desktop

### Added

- Mac app: dictation tones and formatting for AI agents ([#162](https://github.com/williamrogersdev/eavesy/pull/162))

## [0.5.5] - 2026-10-21 - desktop

### Added

- Mac app: make video walkthroughs usable by AI agents ([#151](https://github.com/williamrogersdev/eavesy/pull/151))

### Changed

- Mac app: streamline startup, search, and transcription ([#153](https://github.com/williamrogersdev/eavesy/pull/153))

### Fixed

- Mac app: finish processing jobs when recovery fails ([#159](https://github.com/williamrogersdev/eavesy/pull/159))
- Mac app: recover worker failures and verify benchmark sources ([#157](https://github.com/williamrogersdev/eavesy/pull/157))
- Mac app: finish walkthrough correction and writer error handling ([#154](https://github.com/williamrogersdev/eavesy/pull/154))
- Mac app: keep complete live lines and settle first-sentence revisions ([#150](https://github.com/williamrogersdev/eavesy/pull/150))

## [0.5.4] - 2026-10-20 - desktop

### Added

- Personal dictionary learns human corrections in transcripts and supported pasted text fields, with review and forget controls in Settings.
- Sentence-aware speech repair uses confirmed spellings and retains original meeting transcription alongside corrections.

## [0.5.3] - 2026-10-20 - desktop

### Added

- Mac app: languages, custom words and projects in Mac Settings; word lists that scale ([#136](https://github.com/williamrogersdev/eavesy/pull/136))

### Fixed

- Mac app: ship on-device speech, keep dictation results on screen, cleaner HUD ([#134](https://github.com/williamrogersdev/eavesy/pull/134))

## [0.5.2] - 2026-10-20 - desktop

### Fixed

- Mac app: updater signature check builds without the bundled frontend ([#128](https://github.com/williamrogersdev/eavesy/pull/128))

## [0.5.1] - 2026-10-20 - desktop

### Added

- Mac app: tidy dictated words before they are typed ([#124](https://github.com/williamrogersdev/eavesy/pull/124))
- Mac app: redesign the HUD as a fixed-size pill with stamped results ([#123](https://github.com/williamrogersdev/eavesy/pull/123))
- Mac app: rebrand to the Little Snoop with a Noir & Coral palette ([#122](https://github.com/williamrogersdev/eavesy/pull/122))

### Fixed

- Mac app: keep the HUD's saved frame at the resting pill and resize in Cocoa ([#125](https://github.com/williamrogersdev/eavesy/pull/125))
- Mac app: dictation pastes everything; live captions use Apple's new speech model ([#112](https://github.com/williamrogersdev/eavesy/pull/112))
- Mac app: updater signature check runs without the Swift sidecar ([#121](https://github.com/williamrogersdev/eavesy/pull/121))
- Mac app: HUD sheet opens below the bar and flashes a copyable preview ([#110](https://github.com/williamrogersdev/eavesy/pull/110))

## [0.5.0] - 2026-10-19 - desktop

### Added

- Mac app: stop macOS opening stray older copies of Eavesy ([#118](https://github.com/williamrogersdev/eavesy/pull/118))
- Mac app: report launches, updates and recording starts to PostHog ([#115](https://github.com/williamrogersdev/eavesy/pull/115))
- Mac app: add Capture, View, Window and Help menus ([#109](https://github.com/williamrogersdev/eavesy/pull/109))
- Mac app: live captions follow the spoken language ([#108](https://github.com/williamrogersdev/eavesy/pull/108))
- Mac app: projects and agent-ready transcripts ([#104](https://github.com/williamrogersdev/eavesy/pull/104))
- Mac app: custom vocabulary for transcription ([#97](https://github.com/williamrogersdev/eavesy/pull/97))
- Mac app: replace Sentry with PostHog analytics and error tracking ([#102](https://github.com/williamrogersdev/eavesy/pull/102))

### Fixed

- Mac app: caption language hints never wait, switches outlive a failed start ([#113](https://github.com/williamrogersdev/eavesy/pull/113))
- Mac app: move Eavesy into Applications instead of failing updates from the disk image ([#107](https://github.com/williamrogersdev/eavesy/pull/107))
- Mac app: harden caption language switching ([#111](https://github.com/williamrogersdev/eavesy/pull/111))
- Mac app: make Sentry optional for release builds ([#99](https://github.com/williamrogersdev/eavesy/pull/99))

## [0.4.0] - 2026-10-19 - desktop

### Added

- Mac app: a quiet sound when the mic goes live and when it stops (Settings →
  Sounds), and a strip under the recording bar that shows your words as they
  are heard. ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: a "Bottom center" spot for the recording bar; low on the screen its
  transcript opens upward. ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: a spoken-language setting (Settings → Transcription) with automatic
  detection. ([#95](https://github.com/williamrogersdev/eavesy/pull/95))
- Mac app: click a screenshot to see it full size.
  ([#93](https://github.com/williamrogersdev/eavesy/pull/93))
- Mac app: meetings recorded on your other Macs show up in History.
  ([#96](https://github.com/williamrogersdev/eavesy/pull/96))

### Changed

- Mac app: the recording bar says "Starting…" until the mic is really on, then
  turns red, and "Writing it down…" the moment you stop. While recording the
  panel's toolbar becomes the one live bar with Stop.
  ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: dictation pastes into the app you were in even when it hides its
  text box from Accessibility (browsers, Slack, Notion, VS Code); the words
  also stay on the clipboard then. ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: the setup's "Try it" step puts your dictation in its practice box.
  ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: macOS screenshots are added to History by default, shown whole, at
  full Retina size. ([#93](https://github.com/williamrogersdev/eavesy/pull/93))

### Fixed

- Mac app: a tap while the mic is opening stops the recording instead of being
  lost. ([#94](https://github.com/williamrogersdev/eavesy/pull/94))
- Mac app: fewer invented words on silence, no repetition loops, and live
  captions on older macOS no longer cut words in half.
  ([#95](https://github.com/williamrogersdev/eavesy/pull/95))

## [0.3.0] - 2026-10-18 - desktop

### Added

- Mac app: a new look. Warm light and dark themes, a small mascot that shows
  when Eavesy is listening, a new app and menu bar icon, and a design system in
  [desktop/DESIGN.md](desktop/DESIGN.md).
  ([#76](https://github.com/williamrogersdev/eavesy/pull/76),
  [#77](https://github.com/williamrogersdev/eavesy/pull/77))
- Mac app: a redesigned panel. One row of Talk, Meeting, Screenshot and Video
  buttons; search, filters and day groups in History; an account menu; delete
  for captures; and a composer at the bottom for typed notes, pastes and
  dropped files. macOS screenshots can be added to History automatically.
  ([#77](https://github.com/williamrogersdev/eavesy/pull/77))
- Mac app: guided first-run setup that covers every permission (Microphone,
  Speech Recognition, Accessibility, Input Monitoring, Notifications, Screen
  Recording) and the shortcuts, and can be run again from Settings.
  ([#78](https://github.com/williamrogersdev/eavesy/pull/78),
  [#79](https://github.com/williamrogersdev/eavesy/pull/79),
  [#81](https://github.com/williamrogersdev/eavesy/pull/81))
- Mac app: a real app menu with About and Check for Updates…, also in the menu
  bar icon's menu. ([#73](https://github.com/williamrogersdev/eavesy/pull/73))
- Mac app: an Update button at the top right of the panel whenever a newer
  version is ready; one click installs it and relaunches. Eavesy checks every
  two hours.
- Mac app: a running transcript under the recording bar while you dictate.
  ([#74](https://github.com/williamrogersdev/eavesy/pull/74))

### Changed

- Mac app: dictation pastes at your cursor as soon as you stop, and runs only
  in the recording bar instead of switching the panel to a recording screen.
  Without Accessibility, the text is copied to the clipboard and Eavesy says so.
  ([#74](https://github.com/williamrogersdev/eavesy/pull/74))
- Mac app: shortcut settings can record, clear, reset and swap each shortcut,
  explain conflicts inline, and guide Fn/Globe setup.
  ([#80](https://github.com/williamrogersdev/eavesy/pull/80))
- Mac app: final transcripts arrive sooner, since the transcript no longer waits
  for the summary and the app checks for results more often after you stop.
  ([#72](https://github.com/williamrogersdev/eavesy/pull/72))
- Mac app: a recording has a transcript the moment you stop it. The on-device
  captions taken while recording fill History right away, and the cloud
  transcript replaces them when it is ready. Every recording (voice note,
  meeting, screen) now pastes its transcript as plain text into the text box
  your cursor is in when you stop.
  ([#63](https://github.com/williamrogersdev/eavesy/pull/63))

### Fixed

- Mac app: an empty cloud result no longer wipes the words heard on the Mac,
  which showed as "No speech detected", and quiet or short dictations are no
  longer dropped. ([#72](https://github.com/williamrogersdev/eavesy/pull/72))
- Mac app: the panel moves out of the way of macOS permission prompts so
  "Allow" can be clicked. ([#73](https://github.com/williamrogersdev/eavesy/pull/73))
- Mac app: dictation catches its first words. A spare capture engine is kept
  ready without the mic being live, so recording starts about 100 ms sooner
  after the shortcut. ([#86](https://github.com/williamrogersdev/eavesy/pull/86),
  [#87](https://github.com/williamrogersdev/eavesy/pull/87))

## [0.2.0] - 2026-10-15 - desktop

### Added

- Mac app: live captions in the HUD and launcher while you record, replaced by
  the cloud transcript as each segment is processed.
  ([#48](https://github.com/williamrogersdev/eavesy/pull/48))
- Mac app: dictation fast path using on-device Apple Speech.
  ([#46](https://github.com/williamrogersdev/eavesy/pull/46))
- Contribution front doors: a Code of Conduct (Contributor Covenant 2.1), issue
  forms for bugs and feature requests, a pull request template, CODEOWNERS, and
  a public roadmap in [ROADMAP.md](ROADMAP.md).

### Changed

- Mac app: one-minute recording segments, with rolling notes on a timer.
  ([#43](https://github.com/williamrogersdev/eavesy/pull/43))
- Mac app: live segments upload first, and sync wakes when new work arrives.
  ([#25](https://github.com/williamrogersdev/eavesy/pull/25))
- Merges to `main` deploy to production from GitHub Actions.
- Mac releases run from GitHub Actions: a `desktop-vX.Y.Z` tag builds, notarizes
  and drafts a GitHub Release, and an approved publish job updates R2, the
  updater and the Homebrew cask. See [docs/RELEASING.md](docs/RELEASING.md).

### Fixed

- Mac app: failed stops are recovered within the session, and sync pauses on a
  401 instead of retrying. ([#24](https://github.com/williamrogersdev/eavesy/pull/24))
- Mac app: the device token is kept off the command line, and the launcher has
  a Content Security Policy. ([#30](https://github.com/williamrogersdev/eavesy/pull/30))
- Mac app: recording continues when a single audio segment fails to finalize.
  Before, the failure stopped the recorder mid-meeting before `audio.m4a` was
  written. Failed stops now show in the HUD instead of leaving it frozen, and a
  stop that times out reports an error rather than a zero-length success.
  ([#4](https://github.com/williamrogersdev/eavesy/pull/4))
- Web: fewer duplicate API fetches and D1 round trips. API timing is measured
  so regressions show up in the perf tests.
  ([#1](https://github.com/williamrogersdev/eavesy/pull/1))

## [0.1.9] - desktop

Released before this changelog was started. See the
[GitHub releases](https://github.com/williamrogersdev/eavesy/releases) for
earlier notes.
