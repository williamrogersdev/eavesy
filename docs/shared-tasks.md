# Shared tasks

How a user's agents work with each other, and how one picks its own work up
after its context is gone. Tools: `workers/mcp/src/shared-tasks.ts`. Rules and
storage: `web/src/server/agent-tasks.ts`. The person's side: **Agent work**
(`/app/agents`).

## The model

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
| Handing on | `handoff` says what is done and left. `refs` links notes, recordings and captures. |
| Splitting up | Subtasks report to their parent's log, so one wait on the parent covers them. |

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
- Tasks belong to one account and aren't shared with a team.
- A connection reads tasks with read access and changes them with write access.
  In **Only when asked** mode `resume_work` is hidden. Only the user can delete.
- Up to 200 unfinished tasks per account, 60 new tasks an hour per connection,
  and 40 decisions and limits in force per task. Agents can log 500 entries on a
  task; claims, handoffs and the user's comments stop at 600. Finishing always
  works.
- Waiting on a parent task doesn't renew its claim. Log progress on it.
- If the user deletes a task and an agent then retries the call that created it,
  the task is created again.
- Search and names ignore case for A to Z only.
