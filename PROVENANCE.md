# Why this exists (provenance)

A guard whose history is "nobody remembers" is a guard nobody dares to change. This file is the short
version of where it came from and what it is allowed to do.

## The problem it was built for

On 2026-10-13 this machine started producing sessions that could not be opened: the v4 validator refused
them on load (`session event at seq N message must have role ...`). The first investigation
(`session-305fd0bc-fda1-4a95-914b-7265feb0a683`, 22:44 local) had no way to see *what* a refused batch
contained, because a bad message is rejected on the way to disk and leaves no trace in the log. The
plugin started life as a pure observer for exactly that gap: record the message list a session's first
step was about to write, so a refusal could be attributed to a producer.

A day later the shape of the disaster became clear: `Oishikunaare-Moe-Moe-Kyun` 0.9.9's pre-step hook
returned the conversation it had *read* instead of the step it was handed, and the agent loop appended
every returned entry as a `user/message`. Eight sessions and 585 rows later, the observer became a
guard: `0.2.0` hardened what could be written legally and dropped what could not, and `0.2.1` turned its
own request logging off by default so that a guard keeps its own rule ("only interesting things are
written").

## What it is allowed to do

- Harden the batch a host is about to append (`agent/pre-step`, outermost), and harden what enters the
  inbox (`agent/created` wraps `agent.send`).
- **Drop** a message that cannot be made legal, and record the producer, the class and a stack.
- Never block a session: every countermeasure is wrapped, a failure passes the original decision
  through, and an exception from the chain above is re-thrown rather than swallowed.
- It has no opinion about the content of a message, no permission to write anything except its own log,
  and no authority over the host.

## First commit

`2026-10-15 05:04 +0800` — "dsh-prestep-audit: a guard for the messages a plugin pushes into a session".
Written by an agent session on this machine; the git author name (`Nesarf`) is this machine's git
identity, which every session commits under, so the author field says nothing about whose hands typed
it. The session record does: see `D:\LetMeGo\dsh-home\DSH-DEFENCE.md`.

## How to check it still does what it says

```sh
node test/prestep-audit.mjs                                   # 25 cases, two of them replay the real failure
node D:\DaShaoHuo\scripts\verify-sessions-load.mjs            # every stored session still opens
Get-Content D:\DaShaoHuo\logs\prestep-violations.jsonl -Tail 5  # only interesting things
```
