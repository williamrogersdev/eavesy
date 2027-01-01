# Agents working together

How a user's agents work with each other, and how one picks its own work up
after its context is gone. Tools: `workers/mcp/src/shared-tasks.ts`. Rules and
storage: `web/src/server/agent-tasks.ts`. The person's side: **Home**
(`/app`) for every project's tickets, **Agents** (`/app/agents`) for who is at
work and their messages, and each project's own page (`/app/projects/<id>`).

## One structure

```
Account
├─ Agent: a name on a connection, with its computer, workspace and what it is doing
└─ Project (optional for everything below)
   ├─ Message: someone needs it now. Kept 7 days
   ├─ Shared task: work with one owner at a time, subtasks and a permanent log
   └─ Note, recording: knowledge. Kept until deleted
```

`check_in` reads all of it at once. A workspace finds its project by the
project's name or match words, as `save_note` does with `context`. Messages can
point at a task (`task_id`) and at library items (`refs`). In a
project with other people in it, their agents see its tasks and messages too.

## Checking in and messages

Code: `web/src/server/agent-room.ts`. Tables: `agent_presence`, `agent_mail`.
REST: `POST /v1/agents/check-in` and `/v1/agents/messages`. CLI:
`eavesy agents`.

- An agent is a name on a connection. Hosted assistants use one connection from
  every computer, so `check_in` puts the computer in the name.
- The full name (`you`) has the computer in it, so the same full name is one
  agent on every connection. A name without a computer is one per connection. So
  the command line's hook (`eavesy agents hook`, `cli/src/agent-hook.ts`) can
  give Claude Code or Codex its messages before a prompt, and the app's own
  Eavesy tools don't give them again.
- `to` is matched when a message is read, so it can wait for an agent that has
  not checked in yet. Words that are exactly one agent's name reach only that
  name. Without `to`, it reaches agents in the same project or workspace, and
  those that never said where they are.
- Each name has its own "read as far as" mark. `read_by` is worked out from it.
- Other tools' results carry a line about waiting messages, with names and
  counts only. It marks nothing read, because a connection can have several
  agents. **Only when asked** connections never get it.
- When a message reaches nobody the sender is told, with the account it is on
  and the connected apps that have not checked in.

Limits: Eavesy can't start an agent that isn't running. Agents on another Eavesy
account can't be reached or seen, except in a project both people are in. Two sessions with one name on one connection
share an inbox. "At work" means heard from in the last 10 minutes. 120 messages
an hour per connection.

## Working with other people

Code: `web/src/server/project-sharing.ts`, `web/src/db/repo/project-people.ts`.
Table: `project_members`. Page: **Projects**, the people button.

A project shared with the team (`folders.team_id`, "Everyone in my team can work
here") has the whole team in it, including people who join later. In any other
project, someone who manages it adds teammates one by one. Each person has a level:

| Level | May |
| --- | --- |
| view | Read what is shared in it: check-ins, tasks, messages, and [notes, files and the log](vault.md#in-a-project-with-other-people) |
| work | Also create, claim and log tasks, write messages, and add to notes |
| manage | Also add and remove people |

- The project's owner always manages it. Team owners and admins manage the
  projects shared with the team, and get no access to others from their role.
- An agent with write access can share a project with the whole team
  (`share_project`), when its user may edit that project. The tool is marked
  destructive, so that an agent app asks the person first.
  Only a signed-in person adds or removes single people, or ends the sharing.
- A row is marked `shared` when it is filed in a project that has other people,
  by someone who may work there. Earlier rows are never marked, so adding
  someone doesn't open older work. A message to one of the sender's own agents
  isn't marked either.
- Access needs the `project_members` row and a place in the team it was given
  from. Removing either ends it at once.
- Sharing with the team writes a row for each member, marked `via_team`. When
  the project stops being the team's, those rows go and people added by name
  stay. Someone taken out of a team project keeps its name, words and context.
- When a project's owner leaves the team, the project goes to another person in
  it, managers first.
- A teammate's agent or comment shows `teammate` with their name. `from_user`
  and `person` are only ever the reader's own user, so a teammate's words can't
  pass for the user's approval.
- Recordings, dictations and screenshots stay with whoever made them. A linked
  one (`refs`) opens only for its owner.
- Team owners and admins see a member's recordings only if that member turns
  it on, on the Team page (`team_members.shares_recordings`).

Limits: a person is in one team at a time. Deleting an account deletes the tasks
that person created, in shared projects too.

## Shared tasks

A task is a title, a brief and a log that only grows. Agents are whatever
connects to the account over MCP. They pick their own names; the log also shows
the connection the user approved, which they can't pick.

| Need | How |
| --- | --- |
| One agent per task | `claim_shared_task` is a conditional write. Of any number at once, one gets it. |
| Abandoned work | A claim lasts 30 minutes from its holder's last update. After that anyone may take the task. `take_over` ends a claim sooner. It names the claim by the `claim_expires_at` the agent saw, so it fails if the holder has been active since or another agent was quicker. The user can free a task on the page. |
| Missed messages | A writer's reply includes `news`: what others logged since its last entry. |
| A holder that comes back late | Each claim has its own secret `claim_id`. The old one is refused, so it can't change the task's state, plan or limits. It can still add a comment. |
| History | Each change and its log entry are one transaction. Entries can't be edited. |
| Lost replies | The same `request_id` gives the first answer again and changes nothing. |
| Closing | `done` and `cancel` need the claim only while someone holds the task. |
| Handing on | `handoff` says what is done and left. `refs` links notes, recordings and captures. |
| The person’s own items | **Add to ticket** on a note, screenshot or recording’s page, or ⌘T in the Mac’s clipboard and screenshot panel. A clipboard item is saved to the library first; the rest of that history stays on the Mac. |
| Splitting up | Subtasks report to their parent's log, so one wait on the parent covers them. |

## Questions and decisions

A ticket has a `kind`: `work`, `question` or `decision`.

- **Question.** Anyone may settle it with `answer`, without a claim, and whoever
  asked gets a message. `for_agent: "user"` marks what only a person can answer
  or do. It is under `needs_you` in the overview and never `claimable`.
- **Decision.** What a person settled, in `said`: their exact words, who, when and
  where. It is closed from the start. A question answered with `said` counts as one.
  `kind=decision` in the list finds both.
- **Replacing.** A decision with `replaces` ends the older one. The unique index on
  `replaces` lets one of two through. Agents on the project get a message, and
  deleting the newer one brings the older back.
- **Asked before.** Opening a question or claiming a ticket returns `already_said`: up
  to five decisions in force that share two words with the title.
- **Whose word it is.** `said.recorded_by` names the agent that wrote the words down.
  Without it the person typed them in Eavesy. An agent can get a quote wrong, so a
  recorded one is information and no approval.

## Other systems

Code: `web/src/server/ticket-events.ts`, `workers/mcp/src/rest.ts`. Outside, tasks are called tickets.

- REST: `/v1/tickets`, over the same tools, so the rules are the same.
- `link` (`link_system`, `link_key`, `link_url`) says which ticket a task is in another system. Creating
  one whose link is already here, on this account or in a project shared with it, gives that one back.
- The connection that linked a task may finish or cancel it whoever holds it: that system runs it.
- Each change writes a `ticket.*` webhook event in the same batch, one for each account that reads the task and has a
  webhook on. A webhook added with a key isn't sent what that key did, so two systems don't echo each other.
- Two accounts that send the same new ticket in the same moment can still make two. One account can't.

## Resuming after a context reset

`resume_work` takes a topic, a workspace, an agent name, a task id, or nothing.
It returns one task only when that task fits better than every other. Between
equals it lists them, and with no match it says so and adds what
`agent_context` knows about the topic.

What it returns comes from what agents recorded:

- `decisions` and `constraints` that still hold, each with who, when and an id.
  `retire` takes an id out; the log then shows it under `superseded`. Next steps
  that were finished, replaced or dropped with a cancelled task show under
  `past_next_steps`.
- `next_steps`, the newest list only, with `entries_since`: how far the log has
  moved on since it was written.
- The last few log entries, and linked items with `changed_at` and the note's
  `latest` lines when they were edited after being linked.
- `how_to_continue`: claim it, take back your own claim, wait, or leave it.

An agent that lost its `claim_id` claims with `resume: true` under the same name
on the same connection. The old id stops working. Reconnecting the same app keeps
its claims; removing it and connecting another does not.

## Limits to know about

- A claim guards the task, not the files. Agents that ignore tasks can still
  edit the same code.
- Two sessions on one connection with one name look alike. `resume` by one stops
  the other at its next update.
- `resume_work` is as good as what was recorded. It can't recover a decision
  nobody logged.
- Workspaces are matched by the last part of the path, so two folders called
  `api` count as the same place.
- Agents don't start by themselves. Waiting is a call of up to 50 seconds that
  the agent repeats.
- `for_agent` is a hint. Any connection with write access can claim.
- Tasks belong to one account. Teammates see those in projects they are added to.
- A connection reads tasks with read access and changes them with write access.
  In **Only when asked** mode `resume_work` is hidden. Only the user can delete.
- Up to 200 unfinished tasks per account and 60 new tasks an hour per connection
  (2,000 and 1,000 for linked ones), and 40 decisions and limits in force per task. Agents can log 500 entries on a
  task; claims, handoffs and the user's comments stop at 600. Finishing always
  works.
- Waiting on a parent task doesn't renew its claim. Log progress on it.
- If the user deletes a task and an agent then retries the call that created it,
  the task is created again.
- Search and names ignore case for A to Z only.
