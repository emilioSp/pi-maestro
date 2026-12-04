# Show live agent activity in foreground runs

## Problem

A builder can read files and run tests for minutes without writing a message. The owner sees an elapsed timer but cannot tell what the builder is doing.

## Goal and scope

Address [MAESTRO-29](../../docs/roadmap/maestro-29-show-agent-conversations-live.md) for foreground builder, verifier, and simplifier runs in the main Pi conversation. Use native Pi session activity. `pi-subagents` is a UX reference only: do not import, invoke, or require it.

## Out of scope

Implementing or testing Pi's native rendering, preview, or expand/collapse behavior; background dashboards, post-run transcript browsing, and prompting agents to narrate their work.

## Required behavior

See [spec.md](spec.md).
