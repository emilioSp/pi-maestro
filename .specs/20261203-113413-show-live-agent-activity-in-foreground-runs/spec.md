# Show live agent activity in foreground runs

## Verification boundary

Check the child activity Maestro collects and the progress updates and final result it sends. Remove the existing assertions about Pi's collapsed and expanded rendering from [the delegation test](../../src/delegation/executeTask.unit.test.ts); do not replace them with other Pi UI checks.

## Requirements

### REQ1: Maestro MUST publish foreground agent activity to Pi as it happens

Delta: modified

The builder, verifier, and simplifier cards currently show elapsed time and only the latest assistant text. Alongside elapsed time, publish public assistant text, identifiable tool calls (such as a command or file path), and text output as Pi reports them. A tool call does not depend on an assistant announcement. In the criteria below, live history means the progress content Maestro sends to Pi.

Verified by: [AC1](#ac1-silent-tool-start), [AC2](#ac2-output-before-completion), [AC3](#ac3-tool-outcome)

#### AC1: Silent tool start

- GIVEN a foreground agent has written no commentary
- WHEN it starts a tool
- THEN the live history identifies the active call before the tool returns.

| Silent agent | Tool started | In live history while running |
| --- | --- | --- |
| Builder | bash command `npm test` | `bash` and `npm test` |
| Verifier | read file `src/chat.ts` | `read` and `src/chat.ts` |
| Simplifier | edit file `src/chat.ts` | `edit` and `src/chat.ts` |

#### AC2: Output before completion

- GIVEN a foreground command is still running
- WHEN Pi reports partial text output
- THEN the live history includes that output before the command finishes.

| Running command | Partial output reported | Text in live history before exit |
| --- | --- | --- |
| `npm test` | `PASS chat.test.ts` | `PASS chat.test.ts` |

#### AC3: Tool outcome

- GIVEN the live history identifies a tool as active
- WHEN Pi reports its result
- THEN the live history shows the outcome of that call rather than presenting it as still running.

| Active call | Result reported | Outcome sent to Pi |
| --- | --- | --- |
| `bash: npm test` | Success: `3 passed` | Completed with `3 passed` |
| `read: missing.ts` | Error: `File not found` | Failed with `File not found` |

### REQ2: Maestro MUST supply one ordered history of the current run to Pi's native tool card

Delta: added

Collect public child messages, tool calls, and text results in event order. Streaming updates revise the same entry.

Verified by: [AC4](#ac4-ordered-history), [AC5](#ac5-streamed-result)

#### AC4: Ordered history

- GIVEN a child has sent a public message and completed a file read
- WHEN the child starts another tool
- THEN the progress update Maestro sends to Pi contains the run's activity so far in order.

- Example: A builder says "Checking chat", reads `src/chat.ts` and receives `export const ready = true;`, then starts `npm test`. The update sent at command start contains the message, read call, read result, and running command in that order.

#### AC5: Streamed result

- GIVEN a child command has reported partial output
- WHEN the child reports the full result
- THEN the history Maestro sends to Pi contains one output entry for that call.

| Child command | Partial output | Full result | Output entries sent in the final progress update for this call |
| --- | --- | --- | --- |
| `npm test` | `1 passed` | `1 passed\n2 passed` | One entry: `1 passed\n2 passed` |

### REQ3: Maestro MUST keep the live activity feed separate from the main model's context

Delta: modified

The newly visible tool activity is for the owner. Exclude private reasoning from the progress sent to Pi.

Verified by: [AC6](#ac6-owner-only-output), [AC7](#ac7-private-reasoning-is-not-forwarded)

#### AC6: Owner-only output

- GIVEN a child tool prints text that is not in the final handoff
- WHEN the main model receives the run result
- THEN Maestro has not added that progress text to the main model's conversation.

| Child command output sent to Pi as progress | Final handoff mentions output? | Text absent from main model context |
| --- | --- | --- |
| `progress-marker-42` | No | `progress-marker-42` |

#### AC7: Private reasoning is not forwarded

- GIVEN a child produces both private reasoning and public activity
- WHEN Maestro sends progress to Pi
- THEN the progress contains no private reasoning.

| Child reasoning | Public activity | Text absent from all progress updates |
| --- | --- | --- |
| `private-marker-17` | `bash: npm test` | `private-marker-17` |
