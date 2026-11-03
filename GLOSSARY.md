# Domain glossary

- **Background terminal**: a session-scoped shell process tracked by the process manager, with bounded stdout/stderr tails and a final status after settlement.
- **Completion delivery**: the policy for making a settled background terminal's bounded result model-visible without duplicate notifications, through a persisted structural message, an idle follow-up submission, or a successful status/kill observation. Idle follow-up submission is acknowledged on synchronous host acceptance, not eventual persistence. Reservations keep results owned by an in-flight kill tool; proposals alone do not acknowledge delivery, and aborted waits do not count as observations.
