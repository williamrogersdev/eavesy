# Plan: talk with your agents, and have them talk back

Status: proposal (2026-10-23). It builds on
[agent-architecture.md](agent-architecture.md) (flows 1 and 2: **send** and
**ask**) and doesn't change its model, trust tiers or build order. Where the
two disagree, the architecture doc wins.

## The problem

Dictation today goes one way. You talk, Eavesy pastes text where the cursor
is, and that's it. The agent can't tell you it's done, can't ask you
anything out loud, and can't push back on a vague request before it starts
work. Most of William's agent use is dictating to Claude (desktop app, mostly
the Code tab) and ChatGPT, so that one-way gap is felt every day.

What we want:

1. **Talk to an agent** from anywhere, into the session you mean.
2. **Hear it back:** a short spoken summary when it finishes, a spoken
   question when it needs you.
3. **Clarify before sending:** a quick back-and-forth that turns a ramble into
   a complete request, so the agent does the right thing the first time.
4. **Work in both the Claude desktop app and the CLI.** ChatGPT second.
5. **Reply for me:** when Claude stops, Eavesy tells you what it needs,
   suggests a reply, and on your go-ahead sends that reply into the same
   session. This is William's top ask (2026-10-23).
6. **Many sessions at once:** 20 Claude sessions running at the same time is
   normal. Eavesy has to queue them, name them and never talk over itself.
7. **Hands-free:** "Hey Eavesy" starts talking to it without a hotkey.

## Which surfaces, and how far each can go

The Claude desktop app's **Code tab** and the **CLI** run the same Claude Code
engine, so hooks, plugins and MCP config mostly carry over between them.
Desktop **chat** and ChatGPT have no hooks; they only reach Eavesy through MCP.

| Surface | Send (you → agent) | Know it's done or waiting | Get its reply | MCP |
|---|---|---|---|---|
| Claude Code CLI | A **channel** (pushes into the live session, two-way) or focus-and-paste | `Stop` hook; `Notification` hook (`permission_prompt`, `idle_prompt`) | `Stop` hook's `last_assistant_message` | `eavesy mcp` |
| Claude desktop, Code tab | Focus-and-paste into the composer (today's dictation path) | Same hooks, *if* the Code tab runs user hooks (spike) | Same, if hooks run (spike) | Same plugin, if it loads (spike) |
| Claude desktop, chat | Focus-and-paste | Only if the agent calls an Eavesy tool | Only what the agent sends to an Eavesy tool | `eavesy mcp` (local) |
| ChatGPT app | Focus-and-paste | Only if the agent calls an Eavesy tool | Only what the agent sends to an Eavesy tool | Remote MCP (needs the Mac link) |
| Web chats | The extension (architecture step 6) | Only if the agent calls an Eavesy tool | Same | Remote MCP |

**The design follows from that table: the agent tells Eavesy, Eavesy doesn't
scrape the agent.** One mechanism works on every surface: Eavesy's MCP tools,
plus a short instruction telling the agent to use them. Hooks are the zero-
cooperation fallback for Claude Code, and a channel is the better delivery
path for the CLI. Reading chat windows through Accessibility is out
(architecture: "no reading chat contents"), since it breaks with every UI
change anyway.

**If only one can go first: the Claude Code engine (Code tab + CLI).** It has
hooks, it's where the real work happens, and the same work covers both
places you use it. Desktop chat comes along almost free through the MCP tools.

## How it fits the model (no new nouns)

| Feature | Noun + verb |
|---|---|
| Talk to an agent | capture Item (dictation) → **send** to a Session (exists as flow 1) |
| Clarify mode | capture → a refine step that may **ask** you → **send** |
| Hear it back | Event (`session.waiting`, `session.finished`, `send_to_human`) → attention queue → **spoken** as well as shown |
| Agent asks out loud | **ask** (`ask_human`) → spoken question → your voice answer |

Speech is a second way the HUD presents what comes out of the attention
queue. It isn't a new channel for interrupting you: anything that can be
spoken must first be allowed onto the queue, with the queue's de-duplication
and rate limits (architecture rule 4).

## The pieces

### 1. Speak: a voice for the HUD

- The Swift sidecar gets a `speak(text, voice)` call. v1 uses
  `AVSpeechSynthesizer` with a Premium/Personal Voice: on-device, free and
  instant. A hosted neural voice can come later as a setting.
- Pressing the dictation hotkey, or just starting to talk, stops speech right
  away (barge-in). v1 is turn-based; true full-duplex is step 6.
- Per-session and global mutes. Default: speak only when the HUD would have
  shown a card *and* you haven't touched the target app in the last few
  seconds (you're looking away).
- What gets spoken is always **one or two sentences**. Details stay on screen
  in the HUD card.

### 2. Agent-pulled tools (works in every MCP client)

Both tools already exist in the architecture's tool spec. This plan only adds
a voice field and the instructions that get agents to use them:

- `send_to_human({ text, spoken? })`: `spoken` is a one-sentence version to
  read aloud. Without it, Eavesy summarizes `text` (piece 4).
- `ask_human({ question, spoken?, choices? })`: it's spoken, and the HUD
  listens for a voice answer. The return values don't change (`answered`,
  `dismissed`, `timeout`, `mac_offline`).
  - The microphone opens only after the spoken question ends, stays open for
    at most 30 s of silence, and the HUD shows it's listening the whole time.
  - The transcribed answer shows in the HUD before it's returned. A pick from
    `choices` is read back ("Sending: option 2, *staging*"), and you confirm
    with Return or a click. Otherwise it's sent after you stop talking, with
    a short Undo.
  - An answer is data for the agent, **never an approval**. Saying "yes" to
    a question doesn't approve a tool call, a grant or a stop.
- **The instruction:** the plugin skill, a Claude Desktop project
  instruction and a ChatGPT custom instruction all say the same thing: "When
  you finish a task or need a decision, call `send_to_human` / `ask_human`
  with a one-sentence spoken version." That makes desktop chat and ChatGPT
  work without hooks.

**First slice, as built (remote MCP + desktop `agents/remote.rs`):**

- Both tools are on the remote MCP (`workers/mcp`). Every connection sees
  them, read-only ones too: OAuth clients like ChatGPT get `read` unless they
  ask for more, the tools read nothing from the library, and nothing shows on
  a Mac until you turn on Settings → Dictation → *Claude chat and ChatGPT*
  (off by default).
- **Cloud to Mac is a poll, not a push.** Nothing pushes to the Mac today:
  meetings come down through `cloud_pull` every 30 s, and the `DropsHub`
  socket is only used by the web app. So a message waits in D1
  (`agent_messages`), and the Mac asks `POST /api/agents/inbox` every 3 s
  while the setting is on, with its device token. Each poll also marks the
  Mac as listening (`agent_listeners`, written at most every 15 s), and
  `ask_human` returns `mac_offline` at once when no Mac polled in the last
  45 s.
- `ask_human` holds the MCP call open and reads its own row every 1.5 s.
  Workers have no wall-time limit while the client stays connected, and the
  reads stay far under the subrequest limit. **The wait defaults to 2 minutes
  (30 s to 10 min), not the architecture's 10 minutes**, because the call is
  held and clients cut tool calls off at limits of their own. On timeout the
  row closes, and the next poll takes the card off the Mac. The held call
  marks its row every 10 s (`held_at`). If a client cuts the call off sooner,
  the marks stop: after 25 s the Mac drops the card, and an answer is
  refused, so nobody is told "sent" for an answer no agent gets.
- `send_to_human` keeps nothing for a user with no Mac that polled in the last
  day (`not_enabled`), and a queued message waits 2 hours, so a Mac turned on
  later doesn't read out a backlog.
- **The first Mac that polls takes a message.** No other Mac shows it, so two
  Macs never both speak. If you're at the other Mac, you miss it. The Mac
  link fixes that.
- The answer is typed on the card (`agents_answer` →
  `POST /api/agents/inbox/:id`). Only the Mac that showed the ask can answer
  it, and only while the ask is still waiting. The result goes back only to
  the held call that created the row, and there's no tool for reading other
  rows. Voice answers come with piece 3d.
- Limits: 30 calls per connection per 10 minutes, about 20 waiting messages per
  user, text clipped to 4,000 characters and `spoken` to 300. Remote text
  skips the summarize model. It's said as "*ChatGPT*: …", using the
  connection's name, and `say` gets it with `[[ … ]]` speech commands taken
  out.
- The instruction snippet is in `docs/agent-instructions.md`. Settings has a
  Copy button for it. The server's MCP `instructions` only describe the
  tools: they go to every connection, so they don't tell each one to use them.
- **Next, the push path:** the architecture's MacLink Durable Object (step 7).
  The Mac holds an outbound WebSocket to the DO, `workers/mcp` gets a DO
  binding, and an ask is pushed and answered over the socket, with no D1
  polling. `DropsHub` is the template. It's a new cross-worker binding, so
  it's left for that step. The D1 rows stay as the offline queue.

### 3. Claude Code hooks (no cooperation needed)

Shipped in `plugins/eavesy` and through `eavesy hooks install` (architecture
step 3):

- `Stop`: forward `session_id`, `cwd` and `last_assistant_message` to
  Eavesy. Use `last_assistant_message`, not the transcript file: the docs say
  the transcript is written asynchronously and can lag.
- `UserPromptSubmit`: record the prompt that started the turn, so the
  summary and the suggested reply know what was asked.
- `Notification` with `permission_prompt` / `idle_prompt`: mark the session
  as waiting on you, and speak "Claude in *eavesy* needs approval to run a
  command."
- Reaching the app stays fail-open with the usual 250 ms budget: if Eavesy
  isn't running or doesn't answer, the hook exits and Claude carries on.
  Summarizing happens in the app, not in the hook.

### 3b. Reply for me (the Stop hook holds for your answer)

A Stop hook may answer `{"decision": "block", "reason": "…"}`, and Claude
then keeps going in the **same session** with that reason as its next input.
That gives Eavesy a way to reply into any Claude Code session, desktop Code
tab included if it runs hooks, with no paste and no window focus.

**Spike result (2026-10-23, CLI 2.1.307, `claude -p`, Haiku):** a Stop hook
that blocked with "The user replied: please also say the word BANANA" made
Claude answer `BANANA` in the same session. The input had
`last_assistant_message`, and `stop_hook_active: true` on the second stop.

**First slice, as built (desktop `src-tauri/src/agents/`):**

- The hook is the app's own binary, `Eavesy --agent-hook <event>`,
  written into `~/.claude/settings.json` when you turn on "Claude Code
  sessions" in Settings → Dictation, and taken out when you turn it off. It
  talks to the app over a 0600 Unix socket in the per-user temp dir and exits
  silently within 250 ms when the app isn't running.
- Only attended sessions are held. Claude Code sets
  `CLAUDE_CODE_SESSION_ATTENDED=0` for `claude -p` and SDK child runs and `1`
  for the desktop Code tab, so headless runs and subagents never wait.
- Speech uses macOS's own `say` for now, not the sidecar's
  `AVSpeechSynthesizer`. Swapping it is one function in `speak.rs`.
- Send and edit are on a small reply card at the top right, which never
  takes focus by itself. The card becomes a state of the HUD pill, and sent
  replies land in Eavesy's conversation thread ([assistant.md](assistant.md), I1).
- **Answering by voice** (`agents/voice.rs`): a dictation that starts while
  Eavesy reads out a question, or up to 30 seconds after it stops, answers
  that question's card instead of typing into the front app. "Send it" (and
  a few fixed variants, whole utterance only) sends what Eavesy last offered,
  and so does a bare "yes", but only within 8 seconds of hearing "Send
  that?" to its end (otherwise it asks again);
  "later" and "dismiss" do what the buttons do; "no" sends nothing; anything
  else becomes the draft and is read back ("I'll send: … Send that?"). No
  model picks the command. Approvals and a card you clicked into to type
  never take a dictation. If the session went away in the meantime, the
  words are copied, never pasted into your app.
- **Answering permission prompts and questions** (`agents/request.rs`, since
  2026-12): the `PermissionRequest` hook carries what Claude wants to do. The
  card shows the exact command, file change or arguments, with Allow once,
  Deny (with an optional reason Claude reads) and the "always allow" rules
  Claude Code itself suggests. `AskUserQuestion` comes through the same hook
  and shows its choices. Checked against Claude Code 2.1.358:
  - The hook runs beside Claude's own prompt, in the terminal and over the
    SDK's control protocol, and the first answer counts. So holding it (up to
    29 minutes) never blocks answering in Claude.
  - Answered in Claude: `PostToolUse` or `PostToolUseFailure` clears the card,
    matched by a hash of the tool and its input. Denied or Esc: Claude Code
    ends the hook, and the closed socket clears it.
  - Answers go back as `updatedInput.answers`. The separate free-text
    `response` field does nothing from a hook, so your own words go in as the
    answer to the question.
  - Only a click on the card allows a tool. Voice, the pill's text reply and
    the socket can't. Text too long to show whole can only be denied here, and
    control or text-reordering characters are spelled out. Mode switches and
    `ExitPlanMode` stay in Claude's own prompt.
- **Codex sessions too** (its own switch, off by default). Codex reads the same
  hook format from `~/.codex/hooks.json`; the hook command ends in `codex`.
  Checked against Codex CLI 0.180.0:
  - Codex shows its own prompt, and reads what you type, only after the hook
    ends. So a request or a reply waits on the card for at most 60 seconds, and
    "Ask me there" hands the prompt back at once.
  - Codex skips a hook until you trust it, keyed by its place in the file and a
    hash of its definition. The entries therefore don't depend on any setting,
    and are left where they are when they're already right.
  - The hook's environment doesn't show whether anyone is there. The first line
    of the session's log does: `codex exec` says `"source":"exec"` and never
    waits. Sessions run by Codex's background process carry another terminal's
    environment, so their card doesn't name an app.
  - `updatedInput` and `updatedPermissions` are refused, so there is no "always
    allow", and Codex's own multiple-choice questions don't reach the hook.
  - Not checked: the Codex desktop app and editor extension.
- An end-to-end run of real `claude -p` through the hook and a stand-in app
  continued with the reply in the same session. The Code tab is still
  unverified.

The flow:

1. Claude stops. The hook sends the stop to Eavesy, and once the app has
   acknowledged it, the hook **holds**: it waits for your reply, up to a hold
   window (default 5 minutes, setting). The hook's `timeout` in the plugin
   config is set just above the window.
2. Eavesy's small model reads `last_assistant_message` and the prompt that
   started the turn, then produces two things: a one-sentence summary of
   what Claude needs, and a **suggested reply**.
3. When it's that session's turn in the queue, Eavesy says: "*eavesy-public*
   wants to know whether to ship the HUD fix behind a flag. I'd say: no flag,
   ship it, and open a PR. Send that?"
4. You say "send it", change it out loud ("no, put it behind a flag"; it
   redrafts and reads back), or say "later". Nothing is sent without your
   go-ahead, the same confirm rule as clarify. Silence never sends.
5. Your go-ahead releases the held hook with `decision: block` and your
   reply. Claude continues right where it stopped.
6. If the window runs out, the hook exits normally and the session simply
   ends its turn. Your reply can still go later, through focus-and-paste
   (desktop) or the channel (CLI).

Rules and caveats:

- Eavesy only ever blocks with a reply you confirmed. It never blocks to
  keep Claude going by itself, so there's no loop to guard against.
- While a hook holds, the session looks like it's still working in Claude's
  UI. Twenty held hooks are twenty sleeping processes, which is cheap.
- The reply reaches Claude as Stop-hook feedback, not as a typed user
  message. Claude acted on it in the spike. How the desktop transcript shows
  it is a spike item.
- **Tool approvals don't go through this.** A permission prompt is a
  `Notification`, not a Stop. Eavesy tells you what's being asked and can
  suggest allow or deny, but you still click (decision 4).

### 3c. Many sessions at once

Every waiting session is one item in the attention queue, and the queue
does the talking:

- **Order:** needs an approval, then asked a question, then finished. Oldest
  first within each group.
- **One voice at a time.** Eavesy never speaks while you're talking or
  dictating, and it waits for a pause before starting the next item.
- **A digest first when several are waiting:** "Three sessions need you:
  *eavesy-public*, *repackify*, *docs*. First, *eavesy-public*: …". Finished
  sessions that need nothing are grouped: "Two finished: the lint fix and the
  docs PR."
- **Names:** the project folder plus the session title (desktop) or branch
  (CLI), shortened to something speakable. Two sessions in the same project
  get the branch added.
- **Voice commands:** "next", "skip", "later", "repeat", "what's waiting?",
  and "reply to *repackify*: …" to jump straight to one session.
- The HUD shows the same list, so you can click instead of talking.

### 3d. "Hey Eavesy" (hands-free)

- **Opt-in.** A small on-device wake-word model listens to the mic. Audio
  before the wake word is never stored, transcribed or sent anywhere. While
  it's on, macOS shows the mic indicator all the time. The setting says so.
- After "Hey Eavesy", the HUD opens listening. You stop by pausing, or by
  saying "send it". Then it's the normal flow: dictation to the session you
  name or the one at the front of the queue, and the voice commands above.
- **A false trigger costs nothing.** Nothing is sent without your confirm.
- Pauses while the screen is locked, during meeting recordings, and when you
  turn it off from the menubar.
- **Engine options:** Apple's Sound Analysis with a Create ML classifier
  trained on "Hey Eavesy", openWakeWord (open source), or Picovoice Porcupine
  (custom words, commercial licence). Pick by the spike's false-trigger rate
  and battery cost.
- It depends on Eavesy hearing its own name. Recognition of "Eavesy" in
  dictation is being fixed separately.

### 4. Summarize and clarify (the small model)

One small, fast model call with one prompt each:

- **Summarize:** a turn's final message → "Done: changed three files, tests
  pass. Want a PR?" Skipped when the agent already sent `spoken`.
- **Clarify (opt-in, per send):** your dictation plus a little context →
  either "ready" or **at most two** questions. The questions are spoken.
  - **What leaves the Mac, exactly:** your dictation, the target session's
    name and cwd, and the front app's name and window title (the metadata
    `front_window.rs` already reads, never window contents). Eavesy library
    results go along only when you ask ("check my notes on…"), and the HUD
    lists the items it found before they're sent.
  - **Everything clarify reads is data.** Window titles and library results
    can carry injected text, so they only help the model ask better
    questions. The final request is built from your dictation and your
    answers, nothing else.
  - **Nothing is sent until you confirm.** The final request waits in the
    HUD ("Sending: …") for Return, a click or saying "send it", with Edit and
    Cancel. Silence never sends. An auto-send countdown may come later as a
    setting, off by default.
  - Hold a modifier to skip clarify for one send.
- **Suggest a reply:** a stopped turn's final message plus the prompt that
  started it → a summary of what Claude needs and a suggested reply (piece
  3b).
- **Model:** Claude Haiku-class, run through Eavesy's cloud for signed-in
  users (decided 2026-10-23), with a per-user daily cap. No key to set up.
  It still sends text to a model provider, so it's off until you turn it on,
  and Settings names the provider (rule 8).

### 5. A channel for the CLI (better delivery)

`eavesy mcp` also declares the `claude/channel` capability. Then:

- Dictation sent to a CLI session arrives as a `<channel source="eavesy">`
  event in the live session. No focus-stealing, no paste, no wrong-window
  risk. Channels are the vendor API that the architecture doc's
  pushback section was waiting for; it now lists them as one more delivery
  method in the router.
- **Who can push into a session:** only the app's router. Claude Code starts
  `eavesy mcp` over stdio, and `eavesy mcp` gets what it delivers only from
  the app over the local socket (peer-checked, architecture "The local API").
  It opens no HTTP port, so no other local sender can reach the channel.
- The `reply` tool is `send_to_human`, so it's spoken like everything else.
- **Permission relay over the channel stays off in v1.** Every tool approval
  needs a click in Claude Code or on Eavesy's card (3b, architecture rule 6). Approval
  by voice is decision 4.
- Limits, as of 2026-10-23: channels are a research preview. Custom channels need
  `--dangerously-load-development-channels` until they're allowlisted, they
  don't load with `-p` or the Agent SDK, and they may not exist in the
  desktop Code tab at all (spike). So this is an upgrade for the CLI, not the
  base.

### 6. Full-duplex voice (later, optional engine)

A real back-and-forth where you can interrupt and it backchannels, instead of
taking turns. The "brain" still has to be a model that can read code and call
tools, so a full-duplex model can only be the **voice front end** that hands
real work to the agent session as a tool call.

| Option | Fit |
|---|---|
| OpenAI Realtime (`gpt-realtime`) | Full-duplex, supports tool calls, hosted. The practical choice if this ships soon. *Not checked against OpenAI's docs for this plan; verify before step 6* |
| Open full-duplex models (NVIDIA PersonaPlex, Moshi-family) | Local, but the large ones want datacenter GPUs. Watch |
| **Dessa** (Block) | Speech-only: trained on audio, no text, so it can't read code or call tools by itself. Its announcement says it runs locally on an M4 Max, but it isn't released ("launch links coming soon"). Re-evaluate once it ships *and* has a way to pass text or tool calls in and out |

Step 6 waits until steps 1 to 4 prove people want to talk with agents at all.

## Several Claude accounts and several Macs

William switches between Claude accounts when one runs out of usage, with a
different account on the laptop than on the desktop, and has two ChatGPT
accounts used the same way.

- **Switching Claude accounts doesn't matter.** Hooks, the plugin and
  `eavesy mcp` live in the Mac's Claude Code config (`~/.claude/…`), not in
  the Claude account. Signing in as another account on the same Mac keeps
  them. The exception is a separate config folder per account
  (`CLAUDE_CONFIG_DIR`): then `eavesy hooks install` has to run once for each
  folder, and it should find and offer every folder it sees.
- **The Eavesy account is separate.** The summarize and suggest model runs
  on Eavesy's cloud under your Eavesy sign-in, so Claude usage limits never
  touch it.
- **Each Mac speaks for its own sessions.** Hooks fire on the Mac where the
  session runs. Hearing about your laptop's sessions while you're at the
  desktop needs the Mac link (architecture step 7). Until then, each Mac
  handles its own queue.
- **Usage limits become one more thing to say:** "*repackify* stopped because
  this Claude account is out of usage." Whether a limit stop fires the Stop
  hook, and what the message looks like, is a spike item.
- **ChatGPT:** the remote MCP connection and the instruction snippet are per
  ChatGPT account, so you set up each account once. The Eavesy side doesn't
  care which ChatGPT account calls it.

## Safety

- **No approvals by voice in v1.** Tool permissions, grants and stops still
  need a click (architecture rule 6). Voice can *read out* what's being
  asked.
- **Spoken and gathered text is untrusted.** Agent output, window titles and
  library results can all carry injected text from a web page or a file. TTS
  only speaks it, and clarify only reads it. Nothing is ever turned into a
  request or a command unless you said it.
- **Clarify never sends without your confirm.** The final request waits in
  the HUD until you confirm it. Silence never sends.
- **Voice answers are data, not approvals.** An `ask_human` answer goes back
  to the agent as text. Picks from a list are read back first.
- **Remote stays remote.** A `send_to_human` that arrives through the Mac link
  is spoken only if you turned that on, and the voice says where it came from
  ("ChatGPT says…").

## Performance budgets

| Step | Budget |
|---|---|
| Stop hook fires → speech starts | < 1.5 s with summarize, < 300 ms with `spoken` |
| You start talking → speech stops | < 100 ms |
| End of your answer → next clarify question starts (or "ready") | < 1 s |
| `speak()` call → first audio (on-device voice) | < 150 ms |
| Your "send it" → held hook released | < 200 ms |
| "Hey Eavesy" → HUD listening | < 300 ms |

## Build order

The voice pieces sit on top of the architecture's build order and never route
around it: speaking needs the attention queue (architecture step 1), hooks
need step 3, and the tools need steps 4 and 5.

0. **Spikes (throwaway):**
   - Does the desktop Code tab run hooks from `~/.claude/settings.json` and
     load plugins? Does it support channels?
   - The held Stop hook (piece 3b) in the desktop Code tab: does a block
     reply continue the session, how does the transcript show it, and how
     long a hook `timeout` is allowed? Already passes in the CLI.
   - Wake word: false triggers per hour of normal talk and music, and
     battery cost, for each engine in piece 3d.
   - Do Claude Desktop chat and ChatGPT reliably call `send_to_human` when
     told to in a project or custom instruction? Run 20 tasks on each. Step 3
     goes ahead for a client that calls it in at least 17 of 20. Below that,
     the client gets hooks or paste only.
   - Measure `AVSpeechSynthesizer` latency and quality with Premium voices
     on macOS 26.
1. **Speak and the queue:** sidecar TTS (`say` in the first slice), barge-in, mutes, the attention queue
   reading cards aloud in order, with the digest and names (piece 3c).
   Depends on architecture step 1.
2. **Reply for me, in Claude Code:** the hooks, the cloud summarize and
   suggest call, and the held Stop hook (pieces 3 and 3b). Covers the CLI, and
   the Code tab if the spike says yes. **This is the first thing William
   will notice.**
3. **"Hey Eavesy"** (piece 3d) and the voice commands.
4. **Voice on `send_to_human` / `ask_human`, plus the instruction snippets.**
   This is what brings in desktop chat and ChatGPT. *First slice built (piece
   2): remote MCP tools, the Mac polling for them, typed answers. Voice
   answers wait for step 3, and push waits for the Mac link.*
5. **Clarify mode.**
6. **CLI channel delivery.**
7. **Full-duplex engine**, if steps 1 to 5 get real use.

## Decisions

Made by William on 2026-10-23:

- **Start with the Claude Code engine**, in both the desktop Code tab and the
  CLI. Desktop chat comes through the MCP tools after.
- **Eavesy's cloud runs the small model.** No API key for the user to set up.
- **Reply for me, many sessions and "Hey Eavesy" are in scope** (goals 5
  to 7).

Still open:

1. **Is a talking clarifier OK under "no chat UI of our own"?** It's narrow by
   design: at most two questions, then it hands off, and the real conversation
   stays in your agent. I think that keeps within the rule. If you disagree,
   drop step 5.
2. **Voice approvals for tool calls, ever?** Replies by voice are in. Tool
   approvals aren't yet: if they come, only for tools you mark low-risk, and
   only after Eavesy reads back exactly what will run and you confirm.
3. **Default for speaking:** on when you're away from the target app
   (recommended), always, or only on request?
4. **Hold window for reply-for-me:** 5 minutes by default (recommended), or
   longer? A longer hold keeps more sessions looking busy in Claude's UI.

## Sources

- Claude Code hooks (Stop's `last_assistant_message`, Notification types):
  https://code.claude.com/docs/en/hooks
- Claude Code channels (capability, reply tool, permission relay, research
  preview limits; read 2026-10-23):
  https://code.claude.com/docs/en/channels-reference
- Dessa announcement page (pasted by William, 2026-10-23). The claims about
  local M4 Max inference and the release are the lab's own and unverified.
- Full-duplex landscape (single and secondary sources; verify before public
  copy):
  - https://dev.to/breachprotocol/nvidias-open-full-duplex-voice-model-wants-an-80gb-gpu-4k58
  - https://seed.bytedance.com/en/blog/introducing-seed-full-duplex-speech-llm-attentive-listening-robust-interference-suppression-enabling-more-natural-interaction
