---
type: Roadmap
id: 'MAESTRO-29'
title: 'Show agent conversations live'
status: completed
---

## Objective

Let the `owner` follow an agent's conversation as it happens, as in `pi-subagents`, rather than seeing only the latest assistant text. This extends the progress display
introduced in [MAESTRO-FREE-6](maestro-free-6-show-sdk-agent-activity-through-pi.md).

See the [foreground activity specification](../../.specs/20261203-113413-show-live-agent-activity-in-foreground-runs/spec.md).

## Completed When

1. During a `builder`, `verifier`, or `simplifier` `run`, the `owner` can follow the conversation from the main Pi session without waiting for the agent to finish or
   opening a saved session file.
2. Assistant messages, tool calls, and tool results appear in order as they happen, and earlier entries remain available while the agent continues working.
3. The live conversation is visible to the `owner` without adding its contents to the main model's context.
