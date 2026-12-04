/** Verify running label truncation when the tracker receives a tool start event. */
import type { AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';

import { AgentProgressTracker } from '#src/delegation/AgentProgressTracker.ts';

it.each([
  { length: 133, expected: 'x'.repeat(133), result: 'keeps all 149 characters' },
  { length: 134, expected: 'x'.repeat(131) + '...', result: 'ends with three dots at the limit' },
  {
    length: 135,
    expected: 'x'.repeat(131) + '...',
    result: 'ends with three dots past the limit',
  },
])(
  'GIVEN a command of $length characters WHEN it starts THEN the running label $result',
  ({ length, expected }) => {
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    new AgentProgressTracker(piToolProgressCallback).onEvent({
      type: 'tool_execution_start',
      toolCallId: 'b',
      toolName: 'bash',
      args: { command: 'x'.repeat(length) },
    });
    const content = piToolProgressCallback.mock.lastCall?.[0].content[0];
    expect(content?.type === 'text' && content.text.split('\n')[0]).toBe(
      `[Running] bash: ${expected}`,
    );
  },
);
