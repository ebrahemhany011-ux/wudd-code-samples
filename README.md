# Wudd — code samples

A few small, self-contained pieces of the engineering behind **Wudd** (وَدّ), an Arabic-first AI assistant that runs on Telegram, a web app and a native Android app.

These files are **not** the product source code. They are short samples written from scratch to show how a handful of the harder parts are designed: how work is queued and claimed by several workers, how a duplicate message is refused, how a member is pinned to one chat bot, how sends survive rate limits, and how the Android app applies an update as a patch instead of a full download. The real system is much larger; everything here is trimmed to the part that carries the idea.

They are published as reading material — each file explains the problem it solves and why it is built the way it is.

## What's here

| File | What it does |
| --- | --- |
| [`samples/skip-locked-queue.sql`](samples/skip-locked-queue.sql) | A durable job queue in plain Postgres: one atomic claim with `FOR UPDATE SKIP LOCKED`, a lease so a crashed worker's job comes back, exponential backoff as row data, and a reaper for expired leases. |
| [`samples/queue-worker.ts`](samples/queue-worker.ts) | The consumer side: claim a batch, extend the lease while a job runs, run every handler under a deadline, report the outcome, stop cooperatively. |
| [`samples/dedupe.ts`](samples/dedupe.ts) | Why the same message arrives twice, and how a unique claim row written *before* the work starts makes the second copy a no-op across any number of instances. |
| [`samples/bot-guard.ts`](samples/bot-guard.ts) | A member is assigned the least-loaded bot at signup and never picks one. An update that lands on the wrong bot is not processed — it gets one redirect reply. The only exception is a dead bot. |
| [`samples/telegram-send-queue.ts`](samples/telegram-send-queue.ts) | Sending that survives real life: one in-flight message per chat to keep order, `retry_after` honoured on 429, jitter, retry only what can succeed twice, a hard attempt cap. |
| [`samples/DeltaPatch.kt`](samples/DeltaPatch.kt) | The Android side of a delta update: rebuild the new APK from the installed one plus a small patch, in bounded memory, refusing a patch built for a different build, and never leaving a half-written file. |
| [`samples/make-delta-patch.py`](samples/make-delta-patch.py) | The build side of the same format, so the applier can be tested end to end. |

## How to read them

Each file stands alone. There is nothing to install and nothing to run against a live system: open a file and read it top to bottom. The comment block at the top of every file states the problem it solves, the constraints that shaped it, and the failure it is designed to survive; the code below that is the smallest version of the answer. The SQL file is the only one you can run as-is, against any local Postgres.

They are meant to be read in the order listed, but they do not depend on each other. Nothing here imports the product, and nothing here needs access to it.

## What this is not

This is not the Wudd codebase, not a framework, and not a tutorial series. There are no tests, no CI and no build step, because the point is the design decision in each file rather than a running project. Where a real system would have many more moving parts, the parts that carry the idea are kept and the rest is left out.

## The three problems these are really about

**Nothing may be lost, and nothing may run twice.** A queue row is claimed in a single statement, and every claim carries a lease. A worker that dies mid-job leaves a row whose lease expires, so the job returns to the queue instead of disappearing. Inbound messages get a claim row before any work happens, so a provider retry — or a second instance — finds the claim already taken and drops the duplicate silently.

**At scale, one channel is a bottleneck.** A single chat bot can push roughly thirty messages a second before the platform starts answering 429. Members are therefore spread across several bots, each member pinned to one, so a conversation never splits between two histories. Sending is a queue per chat, and the platform's own `retry_after` is obeyed rather than guessed at.

**Bandwidth is a real cost for members.** The APK is around 15 MB; a release usually changes a few hundred KB of it. The patch format here rebuilds the new file locally from the installed one, verifies both ends with SHA-256, and deletes any partial output on failure.

## Notes

- Every file is independent. There is no build step, no shared module and no dependency between them.
- No API keys, tokens, production table names, internal paths or member data appear anywhere in this repository. Table and column names in the samples are generic (`jobs`, `accounts`, `bots`) and exist only to make the SQL readable.
- `DeltaPatch.kt` and `make-delta-patch.py` share one wire format: gzip, a header of `magic + sha256(base) + sha256(target) + target size`, then `copy` and `literal` operations. The pair was round-trip tested: a 3 MB base with a 250 KB change produced a ~260 KB patch, and the applied result matched the target hash.
- The patch builder cuts the old file by content rather than at fixed offsets. A fixed-size block diff breaks the moment a single byte is inserted near the start: everything after it shifts, nothing matches, and the patch grows to the size of the new file. Content-defined cut points stay aligned across an insertion, which is the difference between a 260 KB patch and a 3 MB one.

## License

MIT — see [LICENSE](LICENSE).
