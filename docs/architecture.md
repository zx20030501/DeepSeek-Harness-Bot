# V0.1 Implementation Notes

## Runtime flow

```text
createTeam
  -> addBot
  -> createTask (pending/ready)
  -> claimTask (assigned + attemptId)
  -> startTask (running)
  -> report / handoff / approval
  -> reviewTask (completed or failed)
```

## Invariants

1. A task can have only one active owner and one active `attemptId`.
2. A handoff invalidates the previous execution attempt; a late result cannot complete the new attempt.
3. A task becomes ready only when all dependencies are completed.
4. Mailbox delivery is separate from task completion. `acknowledged` means the message was consumed, not that the work succeeded.
5. Artifact registration records a local path and digest. It never copies the file to Google Drive.
6. Every state mutation writes an audit event without storing secrets or cookies.
7. If a requested capability is missing, the scheduler does not silently assign the task.

## Deliberate V0.1 limitations

- Single local Captain runtime; no cross-process distributed lease yet.
- No automatic timers or background routines yet.
- No implicit sharing of browser sessions, OAuth tokens or secrets.
- No direct DSH Web route yet; the adapter boundary is prepared for the next integration pass.

