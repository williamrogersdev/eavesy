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
| Abandoned work | A claim lasts 30 minutes from its holder's last update. After that anyone may take the task. `take_over` with a reason, or the user on the page, ends a claim sooner. |
| A holder that comes back late | Each claim has its own secret `claim_id`. The old one is refused, so nothing is written over the next agent's work. |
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
  `retire` takes an id out; the log then shows it under `superseded`.
- `next_steps`, the newest list only, with `entries_since`: how far the log has
  moved on since it was written.
- The last few log entries, and linked items with `changed_since` when they
  were edited after being linked.
- `how_to_continue`: claim it, take back your own claim, wait, or leave it.

An agent that lost its `claim_id` claims with `resume: true` under the same name
on the same connection. The old id stops working.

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
- Up to 200 unfinished tasks per account, 500 entries per task and 60 new tasks
  an hour per connection.
