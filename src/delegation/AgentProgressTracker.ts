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

const preview = (text: string): string => {
  const line = text.replace(/[\r\n]+/g, ' ').trim();

  return line.length >= 150 ? `${line.substring(0, 147)}...` : line;
};

type ToolTarget = { toolName: string; target: unknown };

const toolLabel = ({ toolName, target }: ToolTarget): string => {
  if (!isString(target) || !target.trim()) return toolName;

  return `${toolName}: ${target}`;
};

type Action = { id: string; label: string };

export class AgentProgressTracker {
  private readonly piToolProgressCallback: AgentToolUpdateCallback;
  private readonly startedAt = performance.now();
  private actions: Action[] = [];
  private readonly toolLabels = new Map<string, string>();
  private assistantEntry = randomUUID();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(piToolProgressCallback: AgentToolUpdateCallback) {
    this.piToolProgressCallback = piToolProgressCallback;
  }

  private readonly show = (): void => {
    const seconds = Math.floor((performance.now() - this.startedAt) / 1000);
    const elapsed = `Elapsed: ${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const lines = [...this.actions.map((action) => action.label), elapsed];

    this.piToolProgressCallback({
      content: [{ type: 'text', text: lines.join('\n') }],
      details: undefined,
    });
  };

  private readonly report = ({ id, label }: Action): void => {
    const recent = this.actions.filter((action) => action.id !== id).slice(-5);
    this.actions = [...recent, { id, label: preview(label) }];
    this.show();
  };

  readonly onEvent = (event: AgentSessionEvent): void => {
    if (this.stopped) return;

    switch (event.type) {
      case 'message_update':
      case 'message_end': {
        if (event.message.role !== 'assistant') return;
        const text = extractPublicText(event.message.content).trim();

        if (text) this.report({ id: this.assistantEntry, label: text });

        if (event.type === 'message_end') this.assistantEntry = randomUUID();
        break;
      }

      case 'tool_execution_start': {
        const target = event.args?.command ?? event.args?.path;
        const action = toolLabel({ toolName: event.toolName, target });
        this.toolLabels.set(event.toolCallId, action);
        this.report({ id: event.toolCallId, label: `[Running] ${action}` });
        break;
      }

      case 'tool_execution_end': {
        const label = this.toolLabels.get(event.toolCallId) ?? event.toolName;
        this.toolLabels.delete(event.toolCallId);
        this.report({
          id: event.toolCallId,
          label: `[${event.isError ? 'Failed' : 'Completed'}] ${label}`,
        });
        break;
      }
    }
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
