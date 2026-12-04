/**
 * Objective: Verify builder SDK inputs, saved outcomes, and failure boundaries.
 * Used: With offline Pi tools and scripted SDK executions.
 */

import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readBuilderHandoff } from '#artifacts/builder-handoff/readBuilderHandoff.ts';
import { BUILDER_HANDOFF_STATUSES, PROBE_STATUSES } from '#artifacts/builder-handoff/schema.ts';
import maestroSessionState from '#maestro/session/MaestroSessionState.ts';
import { AgentProgressTracker } from '#src/delegation/AgentProgressTracker.ts';
import { executeRoleTask } from '#src/delegation/executeRoleTask.ts';
import { executeTask } from '#src/delegation/executeTask.ts';
import { TaskExecutionError } from '#src/delegation/TaskExecutionError.ts';
import { TEST_CONFIG } from '#tests/fixtures/config/selected-agents.ts';
import { csvExportEscalation } from '#tests/fixtures/csv-export-escalation.ts';
import { createApprovedWorkflow, doneHandoff, SPEC_ID } from '#tests/support/builder-workflow.ts';
import * as piTestSessions from '#tests/support/pi-session.ts';
import {
  BUILDER_HANDOFF_TOOL,
  recordBuilderHandoffTool,
} from '#tools/child/record-builder-handoff.ts';
import { registerRunBuilderTool } from '#tools/main/run-builder.ts';
import { completeBuilderPass } from '#workflow/builder/completeBuilderPass.ts';
import { WORKFLOW_ROLES } from '#workflow/roles.ts';
import { readWorkflowState } from '#workflow/state/readWorkflowState.ts';
import { WORKFLOW_PHASES } from '#workflow/state/schema.ts';
import { writeWorkflowState } from '#workflow/state/writeWorkflowState.ts';

vi.mock('#src/delegation/executeTask.ts', () => ({ executeTask: vi.fn<typeof executeTask>() }));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(executeTask).mockReset();
  maestroSessionState.deactivate();
});

const normalAssistantMessage: AssistantMessage = {
  role: 'assistant',
  api: 'openai-completions',
  provider: 'openai-codex',
  model: 'offline-test',
  content: [{ type: 'text', text: 'Running the tests.' }],
  stopReason: 'stop',
  timestamp: 0,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
};

describe('native run activity', () => {
  it('GIVEN six completed reads WHEN npm test starts THEN reads two through six precede the command immediately above elapsed time', () => {
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    const { onEvent } = new AgentProgressTracker(piToolProgressCallback);

    for (const path of ['1.ts', '2.ts', '3.ts', '4.ts', '5.ts', '6.ts']) {
      const call = { toolCallId: path, toolName: 'read' };
      onEvent({ type: 'tool_execution_start', ...call, args: { path } });
      onEvent({ type: 'tool_execution_end', ...call, isError: false, result: { content: [] } });
    }

    onEvent({
      type: 'tool_execution_start',
      toolCallId: 'bash',
      toolName: 'bash',
      args: { command: 'npm test' },
    });
    expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
      {
        type: 'text',
        text: [
          '[Completed] read: 2.ts',
          '[Completed] read: 3.ts',
          '[Completed] read: 4.ts',
          '[Completed] read: 5.ts',
          '[Completed] read: 6.ts',
          '[Running] bash: npm test',
          'Elapsed: 0m 0s',
        ].join('\n'),
      },
    ]);
  });

  it('GIVEN npm test streams multiple lines WHEN progress updates THEN the running label remains without an output row', () => {
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    const { onEvent } = new AgentProgressTracker(piToolProgressCallback);
    const call = { toolCallId: 'b', toolName: 'bash', args: { command: 'npm test' } };
    onEvent({ type: 'tool_execution_start', ...call });
    onEvent({
      type: 'tool_execution_update',
      ...call,
      partialResult: { content: [{ type: 'text', text: 'Starting tests\nPASS chat.test.ts\n\n' }] },
    });
    expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
      { type: 'text', text: '[Running] bash: npm test\nElapsed: 0m 0s' },
    ]);
  });

  it.each([
    {
      role: WORKFLOW_ROLES.BUILDER,
      toolName: 'bash',
      args: { command: 'npm test' },
      label: 'bash: npm test',
    },
    {
      role: WORKFLOW_ROLES.VERIFIER,
      toolName: 'read',
      args: { path: 'src/chat.ts' },
      label: 'read: src/chat.ts',
    },
    {
      role: WORKFLOW_ROLES.SIMPLIFIER,
      toolName: 'edit',
      args: { path: 'src/chat.ts' },
      label: 'edit: src/chat.ts',
    },
  ])(
    'GIVEN a silent $role WHEN $toolName starts THEN progress identifies the running call',
    async ({ role, toolName, args, label }) => {
      const { session } = await piTestSessions.create({ extensions: [] });
      const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
      vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
        onEvent?.({ type: 'tool_execution_start', toolCallId: '1', toolName, args });
        expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
          { type: 'text', text: expect.stringContaining('[Running] ' + label) },
        ]);

        return { text: 'Done' };
      });
      await executeRoleTask({
        role,
        cwd: session.sessionManager.getCwd(),
        model: 'unused/model',
        thinkingLevel: 'off',
        prompt: 'Implement the approved task.',
        ui: session.extensionRunner.createContext().ui,
        piToolProgressCallback,
      });
    },
  );

  it('GIVEN an open assistant message WHEN another fragment arrives THEN accumulated text replaces the previous progress before completion', async () => {
    const { session } = await piTestSessions.create({ extensions: [] });
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
      const partial = {
        ...normalAssistantMessage,
        content: [{ type: 'text' as const, text: 'Checking ' }],
      };

      onEvent?.({
        type: 'message_update',
        message: partial,
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Checking ', partial },
      });
      expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
        { type: 'text', text: expect.stringContaining('Checking\n') },
      ]);

      const accumulated = {
        ...normalAssistantMessage,
        content: [{ type: 'text' as const, text: 'Checking validation.' }],
      };

      onEvent?.({
        type: 'message_update',
        message: accumulated,
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: 'validation.',
          partial: accumulated,
        },
      });
      expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
        { type: 'text', text: expect.stringContaining('Checking validation.') },
      ]);

      return { text: 'Done' };
    });
    await executeRoleTask({
      role: WORKFLOW_ROLES.BUILDER,
      cwd: session.sessionManager.getCwd(),
      model: 'unused/model',
      thinkingLevel: 'off',
      prompt: 'Implement the task.',
      ui: session.extensionRunner.createContext().ui,
      piToolProgressCallback,
    });
  });

  it('GIVEN silent bash at 134 seconds WHEN 25 seconds pass without child events THEN elapsed advances to 159 seconds and recent text stays visible', async () => {
    const { session } = await piTestSessions.create({ extensions: [] });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
      onEvent?.({ type: 'message_end', message: normalAssistantMessage });
      onEvent?.({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: {} });
      vi.advanceTimersByTime(134_000);
      expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
        { type: 'text', text: 'Running the tests.\n[Running] bash\nElapsed: 2m 14s' },
      ]);
      vi.advanceTimersByTime(25_000);
      expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
        { type: 'text', text: 'Running the tests.\n[Running] bash\nElapsed: 2m 39s' },
      ]);

      return { text: 'Done' };
    });
    await executeRoleTask({
      role: WORKFLOW_ROLES.BUILDER,
      cwd: session.sessionManager.getCwd(),
      model: 'unused/model',
      thinkingLevel: 'off',
      prompt: 'Implement the task.',
      ui: session.extensionRunner.createContext().ui,
      piToolProgressCallback,
    });
  });

  it.each([
    {
      toolName: 'bash',
      args: { command: 'npm test' },
      isError: false,
      output: '3 passed',
      expected: '[Completed] bash: npm test',
    },
    {
      toolName: 'bash',
      args: { command: 'npm test' },
      isError: true,
      output: 'Expected 200, received 500',
      expected: '[Failed] bash: npm test',
    },
    {
      toolName: 'read',
      args: { path: 'src/chat.ts' },
      isError: false,
      output: 'export const ready = true;',
      expected: '[Completed] read: src/chat.ts',
    },
    {
      toolName: 'edit',
      args: { path: 'src/chat.ts' },
      isError: false,
      output: '-ready = true\n+ready = false',
      expected: '[Completed] edit: src/chat.ts',
    },
  ])(
    'GIVEN an active $toolName WHEN it ends THEN progress reports "$expected"',
    async ({ toolName, args, isError, output, expected }) => {
      const { session } = await piTestSessions.create({ extensions: [] });
      const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
      vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
        onEvent?.({ type: 'tool_execution_start', toolCallId: '1', toolName, args });
        onEvent?.({
          type: 'tool_execution_end',
          toolCallId: '1',
          toolName,
          isError,
          result: { content: [{ type: 'text', text: output }] },
        });
        const content = piToolProgressCallback.mock.lastCall![0].content[0];
        expect(content.type === 'text' && content.text).toBe(`${expected}\nElapsed: 0m 0s`);

        return { text: 'Done' };
      });
      await executeRoleTask({
        role: WORKFLOW_ROLES.BUILDER,
        cwd: session.sessionManager.getCwd(),
        model: 'unused/model',
        thinkingLevel: 'off',
        prompt: 'Implement the task.',
        ui: session.extensionRunner.createContext().ui,
        piToolProgressCallback,
      });
    },
  );

  it('GIVEN a completed 180-second builder WHEN a verifier starts THEN its initial progress has zero elapsed time and no inherited text', async () => {
    const { session } = await piTestSessions.create({ extensions: [] });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
      vi.advanceTimersByTime(180_000);
      onEvent?.({
        type: 'message_end',
        message: {
          ...normalAssistantMessage,
          content: [{ type: 'text', text: 'Build complete.' }],
        },
      });
      onEvent?.({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: {} });

      return { text: 'Done' };
    });
    await executeRoleTask({
      role: WORKFLOW_ROLES.BUILDER,
      cwd: session.sessionManager.getCwd(),
      model: 'unused/model',
      thinkingLevel: 'off',
      prompt: 'Implement the task.',
      ui: session.extensionRunner.createContext().ui,
      piToolProgressCallback,
    });
    piToolProgressCallback.mockClear();
    vi.mocked(executeTask).mockResolvedValueOnce({ text: 'Done' });
    await executeRoleTask({
      role: WORKFLOW_ROLES.VERIFIER,
      cwd: session.sessionManager.getCwd(),
      model: 'unused/model',
      thinkingLevel: 'off',
      prompt: 'Verify the task.',
      ui: session.extensionRunner.createContext().ui,
      piToolProgressCallback,
    });
    expect(piToolProgressCallback).toHaveBeenCalledExactlyOnceWith({
      content: [{ type: 'text', text: 'Elapsed: 0m 0s' }],
      details: undefined,
    });
  });

  it('GIVEN a public message and a finished read WHEN bash starts THEN progress lists the newest activity last without private reasoning', async () => {
    const { session } = await piTestSessions.create({ extensions: [] });
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();
    vi.mocked(executeTask).mockImplementationOnce(async ({ onEvent }) => {
      onEvent?.({
        type: 'message_end',
        message: {
          ...normalAssistantMessage,
          content: [
            { type: 'thinking', thinking: 'private-marker-17' },
            { type: 'text', text: 'Checking chat' },
          ],
        },
      });
      onEvent?.({
        type: 'tool_execution_start',
        toolCallId: 'r',
        toolName: 'read',
        args: { path: 'src/chat.ts' },
      });
      onEvent?.({
        type: 'tool_execution_end',
        toolCallId: 'r',
        toolName: 'read',
        isError: false,
        result: { content: [{ type: 'text', text: 'export const ready = true;' }] },
      });
      onEvent?.({
        type: 'tool_execution_start',
        toolCallId: 'b',
        toolName: 'bash',
        args: { command: 'npm test' },
      });
      expect(piToolProgressCallback.mock.lastCall?.[0].content).toEqual([
        {
          type: 'text',
          text: expect.stringContaining(
            'Checking chat\n[Completed] read: src/chat.ts\n[Running] bash: npm test',
          ),
        },
      ]);
      expect(JSON.stringify(piToolProgressCallback.mock.calls)).not.toContain('private-marker-17');

      return { text: 'Done' };
    });
    await executeRoleTask({
      role: WORKFLOW_ROLES.BUILDER,
      cwd: session.sessionManager.getCwd(),
      model: 'unused/model',
      thinkingLevel: 'off',
      prompt: 'Implement the task.',
      ui: session.extensionRunner.createContext().ui,
      piToolProgressCallback,
    });
  });
});

describe('run builder tool', () => {
  it('GIVEN an approved workflow WHEN the builder is called without a progress callback THEN it rejects the call and stays ready for builder', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);
    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    await expect(tool.execute('test-call', { specId: SPEC_ID })).rejects.toThrow(
      'Maestro requires a Pi tool progress callback.',
    );
    expect((await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).phase).toBe(
      WORKFLOW_PHASES.READY_FOR_BUILDER,
    );
  });

  it('GIVEN a ready-for-verifier workflow whose builder report still contains escalations WHEN the builder reports completion THEN the run fails because the report status and phase disagree', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: csvExportEscalation,
      });
      const state = await readWorkflowState(paths.getWorkflowPath(SPEC_ID));
      await writeWorkflowState({
        path: paths.getWorkflowPath(SPEC_ID),
        state: { ...state, phase: WORKFLOW_PHASES.READY_FOR_VERIFIER },
      });

      return { text: 'Completed successfully' };
    });
    await expect(
      tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow(
      'Builder protocol error: Builder handoff status does not match workflow phase "ready-for-verifier".',
    );
  });

  it('GIVEN no saved escalation report WHEN the builder reports completion THEN the run fails with a protocol error', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      const completed = await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: csvExportEscalation,
      });

      await rm(completed.handoffPath);

      return { text: 'Completed successfully' };
    });
    await expect(
      tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow('Builder protocol error:');
  });

  it('GIVEN a done report in escalation-decisions WHEN the builder reports completion THEN the run fails with a protocol error', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      const completed = await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: csvExportEscalation,
      });

      const handoff = JSON.parse(await readFile(completed.handoffPath, 'utf8'));
      handoff.status = BUILDER_HANDOFF_STATUSES.DONE;
      handoff.escalations = [];
      handoff.acceptanceCriteria = [];
      await writeFile(completed.handoffPath, JSON.stringify(handoff));

      return { text: 'Completed successfully' };
    });
    await expect(
      tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow('Builder protocol error:');
  });

  it('GIVEN an answered escalation question WHEN the builder reports completion THEN the run fails with a protocol error', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      const completed = await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: csvExportEscalation,
      });

      const handoff = JSON.parse(await readFile(completed.handoffPath, 'utf8'));
      handoff.escalations[0].resolution = {
        selectedOptionId: 'exclude',
        decision: 'Exclude archived rows',
        reason: 'Keep exports current',
      };
      await writeFile(completed.handoffPath, JSON.stringify(handoff));

      return { text: 'Completed successfully' };
    });
    await expect(
      tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow('Builder protocol error:');
  });

  it('GIVEN builder run inputs WHEN the tool schema is checked THEN a spec ID is required and extra fields are rejected', async () => {
    const { tool } = await piTestSessions.createRegisteredTool({
      extension: registerRunBuilderTool,
    });

    expect(Value.Check(tool.parameters, { specId: SPEC_ID })).toBe(true);
    expect(Value.Check(tool.parameters, {})).toBe(false);
    expect(
      Value.Check(tool.parameters, {
        specId: SPEC_ID,
        branch: 'main',
      }),
    ).toBe(false);
  });

  it('GIVEN an approved workflow WHEN the builder saves a done report THEN the run uses the configured SDK inputs and current project and returns that report in ready-for-verifier', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow({
      agents: { builder: { model: 'openai-codex/gpt-6.1-sol', thinking: 'high' } },
    });

    const { tool, notify } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    const sessionFile = join(repository.path, 'child.jsonl');
    await writeFile(sessionFile, '{}\n');
    const controller = new AbortController();
    vi.mocked(executeTask).mockImplementationOnce(async () => {
      await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: {
          status: BUILDER_HANDOFF_STATUSES.DONE,
          escalations: [],
          summary: 'The approved change was implemented.',
          acceptanceCriteria: [
            {
              id: 'AC1',
              probe: 'npm test',
              probeStatus: PROBE_STATUSES.PASSED,
            },
          ],
          notes: [],
        },
      });

      return { text: 'Completed successfully', sessionFile };
    });

    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();

    const result = await tool.execute(
      'test-call',
      { specId: SPEC_ID },
      controller.signal,
      piToolProgressCallback,
    );

    expect(piToolProgressCallback).toHaveBeenCalledWith({
      content: [{ type: 'text', text: 'Elapsed: 0m 0s' }],
      details: undefined,
    });

    const saved = await readBuilderHandoff({
      path: await paths.getActiveBuilderHandoffPath(SPEC_ID),
      specId: SPEC_ID,
    });

    expect(result.details).toEqual({
      outcome: BUILDER_HANDOFF_STATUSES.DONE,
      specId: SPEC_ID,
      phase: WORKFLOW_PHASES.READY_FOR_VERIFIER,
      handoff: saved,
    });

    const receivedRequest = vi.mocked(executeTask).mock.calls[0][0];
    expect(receivedRequest).toMatchObject({
      cwd: repository.path,
      model: 'openai-codex/gpt-6.1-sol',
      thinkingLevel: 'high',
      prompt: expect.stringContaining(SPEC_ID),
    });
    expect(receivedRequest).toMatchObject({
      prompt: expect.stringContaining(repository.path),
    });

    expect(result.details).toMatchObject({
      outcome: BUILDER_HANDOFF_STATUSES.DONE,
      specId: SPEC_ID,
      phase: WORKFLOW_PHASES.READY_FOR_VERIFIER,
      handoff: { status: BUILDER_HANDOFF_STATUSES.DONE, escalations: [] },
    });
    const input = vi.mocked(executeTask).mock.calls[0][0];
    expect(input.signal).toBe(controller.signal);
    expect(input.roleGuidance).toBe(
      await readFile(new URL('../../../agents/builder.md', import.meta.url), 'utf8'),
    );
    expect(input.additionalTools.map((tool) => tool.name)).toEqual([BUILDER_HANDOFF_TOOL.NAME]);
    expect(notify).toHaveBeenCalledWith(`Saved child session: ${sessionFile}`, 'info');
  });

  it('GIVEN an approved workflow WHEN the builder saves an escalation report THEN the run returns that report and the workflow waits in escalation-decisions', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      const opened = await completeBuilderPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: csvExportEscalation,
      });

      expect(opened.state.phase).toBe(WORKFLOW_PHASES.ESCALATION_DECISIONS);

      return { text: 'Completed successfully' };
    });

    const result = await tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn());

    const saved = await readBuilderHandoff({
      path: await paths.getActiveBuilderHandoffPath(SPEC_ID),
      specId: SPEC_ID,
    });

    expect(result.details).toEqual({
      outcome: BUILDER_HANDOFF_STATUSES.ESCALATION,
      specId: SPEC_ID,
      phase: WORKFLOW_PHASES.ESCALATION_DECISIONS,
      handoff: saved,
    });

    expect(result.details).toMatchObject({
      outcome: BUILDER_HANDOFF_STATUSES.ESCALATION,
      phase: WORKFLOW_PHASES.ESCALATION_DECISIONS,
      handoff: { ...csvExportEscalation, version: '1.0.0', specId: SPEC_ID },
    });
  });

  it('GIVEN the builder saved no report and left builder-running unchanged WHEN it reports completion THEN the run fails with an unexpected workflow phase error', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      return { text: 'Completed successfully' };
    });

    await expect(
      tool.execute('test-call', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow(
      new Error(
        `Builder protocol error: Builder returned with unexpected workflow phase "${WORKFLOW_PHASES.BUILDER_RUNNING}"..`,
      ),
    );
    await expect(readWorkflowState(paths.getWorkflowPath(SPEC_ID))).resolves.toMatchObject({
      phase: WORKFLOW_PHASES.BUILDER_RUNNING,
    });
  });
});

it.each([
  { failure: 'model error', cause: new Error('Provider unavailable') },
  {
    failure: 'interruption',
    cause: Object.assign(new Error('Child interrupted'), { name: 'AbortError' }),
  },
])(
  'GIVEN a builder $failure with a saved session WHEN execution stops THEN the path is displayed and the workflow stays builder-running without a handoff',
  async ({ cause }) => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow();

    const { tool, notify } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    const sessionFile = join(repository.path, 'child.jsonl');
    await writeFile(sessionFile, '{}\n');

    vi.mocked(executeTask).mockRejectedValueOnce(new TaskExecutionError({ cause, sessionFile }));
    await expect(
      tool.execute('failed-run', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow(cause.message);
    expect(notify).toHaveBeenCalledExactlyOnceWith(`Saved child session: ${sessionFile}`, 'info');
    expect(executeTask).toHaveBeenCalledOnce();
    expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
      phase: WORKFLOW_PHASES.BUILDER_RUNNING,
    });
    await expect(
      access(paths.getBuilderHandoffPath({ specId: SPEC_ID, handoffPassNumber: 1 })),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

it('GIVEN a builder that saved a session but no handoff WHEN execution finishes THEN the protocol error displays the path and leaves the workflow builder-running without a handoff', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);

  const { paths, repository } = await createApprovedWorkflow();

  const { tool, notify } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: registerRunBuilderTool,
  });

  const sessionFile = join(repository.path, 'child.jsonl');
  await writeFile(sessionFile, '{}\n');

  vi.mocked(executeTask).mockResolvedValueOnce({ text: 'Completed successfully', sessionFile });
  await expect(tool.execute('failed-run', { specId: SPEC_ID }, undefined, vi.fn())).rejects.toThrow(
    'Builder protocol error',
  );
  expect(notify).toHaveBeenCalledExactlyOnceWith(`Saved child session: ${sessionFile}`, 'info');
  expect(executeTask).toHaveBeenCalledOnce();
  expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
    phase: WORKFLOW_PHASES.BUILDER_RUNNING,
  });
  await expect(
    access(paths.getBuilderHandoffPath({ specId: SPEC_ID, handoffPassNumber: 1 })),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('GIVEN a builder execution error without a saved session WHEN execution stops THEN no session path is displayed', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);

  const { repository } = await createApprovedWorkflow();

  const { tool, notify } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: registerRunBuilderTool,
  });

  vi.mocked(executeTask).mockRejectedValueOnce(
    new TaskExecutionError({ cause: new Error('Failed before saving') }),
  );
  await expect(tool.execute('failed-run', { specId: SPEC_ID }, undefined, vi.fn())).rejects.toThrow(
    'Failed before saving',
  );
  expect(notify).not.toHaveBeenCalled();
});

it.each([
  { simplifier: true, phase: WORKFLOW_PHASES.SIMPLIFIER_RUNNING },
  { simplifier: false, phase: WORKFLOW_PHASES.SCORER_RUNNING },
])(
  'GIVEN verifier disabled and simplifier=$simplifier WHEN builder completes THEN $phase is saved without verifier delegation',
  async ({ simplifier, phase }) => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createApprovedWorkflow({
      agents: { verifier: { required: false }, simplifier: { required: simplifier } },
    });

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunBuilderTool,
    });

    const { tool: childTool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: (pi) => {
        pi.registerTool(recordBuilderHandoffTool);
      },
    });

    vi.mocked(executeTask).mockImplementationOnce(async () => {
      await childTool.execute('record-builder', { specId: SPEC_ID, ...doneHandoff() });

      return { text: 'Saved' };
    });
    const result = await tool.execute('builder-only', { specId: SPEC_ID }, undefined, vi.fn());
    expect(result.details).toMatchObject({ phase, outcome: BUILDER_HANDOFF_STATUSES.DONE });
    expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({ phase });
    expect(executeTask).toHaveBeenCalledOnce();
    expect(result.content).toEqual([
      {
        type: 'text',
        text: expect.stringContaining(
          simplifier
            ? 'Verifier skipped by configuration'
            : 'Verifier and simplifier skipped by configuration',
        ),
      },
    ]);
  },
);

it('GIVEN configuration without a scorer field and with verifier and simplifier disabled WHEN the builder completes THEN candidate-ready is saved without classification and scoring is reported skipped', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);

  const { paths, repository } = await createApprovedWorkflow({
    agents: { verifier: { required: false }, simplifier: { required: false } },
  });

  const configPath = join(repository.path, '.pi/maestro.json');
  const { scorer: _scorer, ...existingConfig } = JSON.parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, JSON.stringify(existingConfig));

  const { tool, session } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: registerRunBuilderTool,
  });

  const { tool: childTool } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: (pi) => {
      pi.registerTool(recordBuilderHandoffTool);
    },
  });

  const classify = vi.spyOn(session.modelRuntime, 'classify');
  vi.mocked(executeTask).mockImplementationOnce(async () => {
    await childTool.execute('record-builder', { specId: SPEC_ID, ...doneHandoff() });

    return { text: 'Saved' };
  });

  const result = await tool.execute('builder-only', { specId: SPEC_ID }, undefined, vi.fn());

  expect(result.details).toMatchObject({ phase: WORKFLOW_PHASES.CANDIDATE_READY });
  expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
    phase: WORKFLOW_PHASES.CANDIDATE_READY,
  });
  expect(classify).not.toHaveBeenCalled();
  expect(result.content).toEqual([
    {
      type: 'text',
      text: expect.stringContaining('Report scoring as skipped in the final summary'),
    },
  ]);
});
