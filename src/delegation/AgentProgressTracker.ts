/**
 * Objective: Publish elapsed time and ordered public child activity through Pi's progress callback.
 * Used: For the lifetime of one foreground role execution.
 */

import { randomUUID } from 'node:crypto';

import type { AgentSessionEvent, AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent';

const isString = (value: unknown): value is string => typeof value === 'string';

const extractPublicText = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .filter((block) => block?.type === 'text' && isString(block.text))
        .map((block) => block.text)
        .join('\n')
    : '';

export class AgentProgressTracker {
  private readonly onUpdate: AgentToolUpdateCallback | undefined;
  private readonly startedAt = performance.now();
  private readonly history = new Map<string, string>();
  private readonly toolLabels = new Map<string, string>();
  private assistantEntry = randomUUID();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(onUpdate?: AgentToolUpdateCallback) {
    this.onUpdate = onUpdate;
  }

  private readonly show = (): void => {
    const seconds = Math.floor((performance.now() - this.startedAt) / 1000);
    const elapsed = `Elapsed: ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    this.onUpdate?.({
      content: [{ type: 'text', text: [elapsed, ...this.history.values()].join('\n\n') }],
      details: undefined,
    });
  };

  readonly onEvent = (event: AgentSessionEvent): void => {
    if (this.stopped || !this.onUpdate) return;

    switch (event.type) {
      case 'message_update': {
        if (event.message.role !== 'assistant') return;
        const text = extractPublicText(event.message.content);

        if (!text) return;
        this.history.set(this.assistantEntry, text);
        break;
      }

      case 'message_end': {
        if (event.message.role !== 'assistant') return;
        const text = extractPublicText(event.message.content);

        if (text) this.history.set(this.assistantEntry, text);
        this.assistantEntry = randomUUID();

        if (!text) return;
        break;
      }

      case 'tool_execution_start': {
        const target = event.args?.command ?? event.args?.path;
        const label = isString(target) ? `${event.toolName}: ${target}` : event.toolName;
        this.toolLabels.set(event.toolCallId, label);
        this.history.set(`call:${event.toolCallId}`, `Running: ${label}`);
        break;
      }

      case 'tool_execution_update': {
        const text = extractPublicText(event.partialResult?.content);

        if (!text) return;
        this.history.set(`output:${event.toolCallId}`, text);
        break;
      }

      case 'tool_execution_end': {
        const label = this.toolLabels.get(event.toolCallId) ?? event.toolName;
        this.history.set(
          `call:${event.toolCallId}`,
          `${event.isError ? 'Failed' : 'Completed'}: ${label}`,
        );
        const text = extractPublicText(event.result?.content);

        if (text) this.history.set(`output:${event.toolCallId}`, text);
        break;
      }

      default:
        return;
    }

    this.show();
  };

  readonly startShow = (): void => {
    this.timer = setInterval(this.show, 1000);
    this.show();
  };

  readonly stopShow = (): void => {
    this.stopped = true;
    clearInterval(this.timer);
  };
}
