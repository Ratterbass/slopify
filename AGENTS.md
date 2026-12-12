# Working agreement for autonomous feature work

- The source of truth for what is done and what remains is `docs/PROGRESS.md`.
  Read it at the start of every session. Update it after every completed item,
  in the same commit as the work.
- Work through items in order without waiting for confirmation. Finishing one
  item is never a reason to stop; start the next one.
- Do not stop to summarize remaining work. Remaining work is done, not reported.
- Only stop when (a) every item in PROGRESS.md is done, or (b) you hit a real
  blocker, defined as: a missing secret/credential/hardware you cannot work
  around, a decision that changes the product and cannot be reasonably assumed, or
  a failing check you cannot fix after three distinct attempts. Everything else
  gets a documented assumption and continues.
- If an item is large, split it into slices of roughly one commit each, write the
  slices into PROGRESS.md, and do them one by one.
- Every item ends with: tests added or updated, lint and tests passing, a commit
  with a clear message, and PROGRESS.md updated.
- Never mark an item done if it is stubbed, mocked in production code, or only
  partially working. Use the status "partial" with a note instead.
- Never delete or weaken tests to make checks pass.