# Library quality evaluations

`bun bench/library/evaluate.ts` checks citation boundaries without network calls or paid inference. It writes an offline report and explicitly marks model quality unmeasured.

To measure the answer model, set `CLOUDFLARE_ACCOUNT_ID` and a `CLOUDFLARE_API_TOKEN` that can run Workers AI on your own account, then run:

```sh
bun bench/library/evaluate.ts --live --compare
```

This sends only the synthetic fixtures in `fixtures.ts` to Workers AI, at list prices (a few cents for all three models). Without `--compare` it runs the model the product uses (`LIBRARY_MODEL` in `src/lib/ai/workers-ai.ts`). The report contains answers, exact quotes, latency, and automatic checks for abstention, names, amounts, negation, proposals, commitments, changed decisions and prompt injection. Human review is still required to judge whether the cited words support each claim. Passing a synthetic check is not proof of production quality.

Extend the corpus with licensed or explicitly authorized audio and manually checked questions. Keep private fixtures, provider responses and raw audio outside Git. Expand the existing two-track bench for transcription; do not label model guesses as human ground truth.
