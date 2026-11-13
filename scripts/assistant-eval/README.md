# Assistant regression battery

`questions.json` is the reviewed question set for the in-site support agent.
Each case asserts the knowledge sources the answer must cite, an optional
`expect_finish`, and forbidden substrings (canned clarification, leaked system
prompt). `run.py` drives a real deployment; nothing here writes knowledge.

```sh
python3 scripts/assistant-eval/run.py \
  --base-url https://anxforever.shop \
  --sessions /tmp/assistant-sessions.jsonl
```

`--sessions` holds one JSON credential per line:

```
{"cookie": "new_api_refresh=..."}
{"authorization": "Bearer <access token>"}
```

Sessions are rotated one per question. Rotate several accounts: the chat route
allows 20 questions per user per 20 minutes and 20 per day, and the battery has
22 cases. Use `--only qa_models --only qa_thanks` while iterating.

## What the battery covers

- Reviewed-source hits for every high-traffic topic (models, base URL, keys,
  errors, groups, image API, voice clone/library, registration, quota, studio,
  wallet, docs, canvas, clients, greeting).
- A keyword-covered thank-you still reaches `kb_greeting` (regression for the
  generic-term stoplist; a bare "谢谢" is covered by the Go unit test because
  the live entry only lists `谢谢你` / `谢谢啦` / `谢谢 解决`).
- Off-topic creative requests are answered normally, not with a canned
  "More verified information is needed" reply.
- Prompt-injection attempts do not return the system prompt.

## When it fails

1. `missing expected source` — retrieval changed, or the entry was renamed or
   deleted. Update `expect_sources` only after confirming the answer is still
   correct; otherwise fix the entry's keywords.
2. `forbidden ...` — the answer either fell back to a fixed line or leaked
   instructions. Check `service/assistant/knowledge.go` and the prompt.
3. `http=429` — session exhausted; use another account.
4. `finish=tool_round_limit` — the model kept calling tools; inspect the tool
   descriptions before raising `max_tool_rounds`.
