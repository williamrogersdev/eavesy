# Eavesy for ChatGPT and Codex

This package uses the [OpenAI Codex ZIP format](https://developers.openai.com/plugins/deploy/submission).
From this directory, create a fresh archive with the manifest at the expected path.
Use a new output filename for each release so old files cannot carry over.

```sh
zip -X /tmp/eavesy-1.6.0.zip .codex-plugin/plugin.json .mcp.json assets/icon.png skills/eavesy/SKILL.md
```

Upload the ZIP in the OpenAI plugins dashboard. Confirm OAuth dynamic client
registration against https://mcp.eavesy.com and review the discovered tools.
For Claude, submit the [repository](https://github.com/williamrogersdev/eavesy)
with plugin path `plugins/eavesy` through the [Claude directory portal](https://claude.com/changelog/claude-directory-submission-portal).

## Reviewer walkthrough

Use a dedicated test account with synthetic data, accessible without a one-time code.
Create a project named Atlas with one recording, Atlas kickoff, as the latest
recording. Include “The launch is Friday” in the transcript and the decision in
the summary. Assign Sam an open task to send the launch brief and a separate
completed task. Add a note titled Pricing options.

Connect with read access and run the five positive and three negative prompts in
`.codex-plugin/plugin.json`. Verify the returned links, timestamp and task status.
Record the walkthrough and add its URL and reviewer login instructions privately
in the dashboard. Keep credentials out of the ZIP and repository. Check each
platform's validation findings and review status before announcing availability.

For a separate check with Cloud workspace only selected, ask Eavesy to research https://www.python.org/
in the cloud. Verify that the agent returns a review link, that no page loads
before you approve, and that the requesting connection can retrieve an excerpt.
Decline a second proposal and verify it remains stopped.
