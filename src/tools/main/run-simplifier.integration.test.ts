/**
 * Objective: Prove simplifier delegation, Git skips, and result boundaries.
 * Used: With real Pi tools and scripted SDK executions, without model calls.
 */

import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import type { AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import { afterEach, describe, expect, it, vi } from 'vitest';

import maestroSessionState from '#maestro/session/MaestroSessionState.ts';
import { MAESTRO_STATUS_KEY } from '#maestro/status/refreshMaestroStatus.ts';
import { executeTask } from '#src/delegation/executeTask.ts';
import { TaskExecutionError } from '#src/delegation/TaskExecutionError.ts';
import { TEST_CONFIG } from '#tests/fixtures/config/selected-agents.ts';
import { createApprovedWorkflow, SPEC_ID } from '#tests/support/builder-workflow.ts';
import * as piTestSessions from '#tests/support/pi-session.ts';
import { initTestGitRepository } from '#tests/support/temp-repository.ts';
import {
  recordSimplifierHandoffTool,
  SIMPLIFIER_HANDOFF_TOOL,
} from '#tools/child/record-simplifier-handoff.ts';
import { registerRunSimplifierTool } from '#tools/main/run-simplifier.ts';
import { completeSimplifierPass } from '#workflow/simplifier/completeSimplifierPass.ts';
import { readWorkflowState } from '#workflow/state/readWorkflowState.ts';
import { WORKFLOW_EVENTS, WORKFLOW_PHASES } from '#workflow/state/schema.ts';
import { writeWorkflowState } from '#workflow/state/writeWorkflowState.ts';
import { transitionWorkflow } from '#workflow/transitions.ts';

const createSimplifierWorkflow = async () => {
  const workflow = await createApprovedWorkflow();

  const events = [
    WORKFLOW_EVENTS.RUN_BUILDER,
    WORKFLOW_EVENTS.BUILDER_DONE,
    WORKFLOW_EVENTS.RUN_VERIFIER,
    WORKFLOW_EVENTS.VERIFIER_DONE,
  ];

  await writeWorkflowState({
    path: workflow.paths.getWorkflowPath(SPEC_ID),
    state: events.reduce(
      (state, event) => transitionWorkflow({ config: TEST_CONFIG, state, event }),
      workflow.state,
    ),
  });

  return workflow;
};

vi.mock('#src/delegation/executeTask.ts', () => ({ executeTask: vi.fn<typeof executeTask>() }));

afterEach(() => {
  vi.mocked(executeTask).mockReset();
  maestroSessionState.deactivate();
});

describe('run simplifier', () => {
  it('GIVEN Git reports no repository WHEN simplification is requested THEN Maestro skips the agent, saves scorer-running, and directs the caller to scoring', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createSimplifierWorkflow();
    // The entry route succeeds in a project with no Git repository.
    expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
      phase: WORKFLOW_PHASES.SIMPLIFIER_RUNNING,
    });

    const extension = (pi: ExtensionAPI): void => {
      vi.spyOn(pi, 'exec').mockResolvedValue({
        code: 0,
        stdout: 'false\n',
        stderr: '',
        killed: false,
        truncated: false,
      });
      registerRunSimplifierTool(pi);
    };

    const { tool, notify } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension,
    });

    expect(Value.Check(tool.parameters, { specId: SPEC_ID })).toBe(true);
    expect(Value.Check(tool.parameters, { specId: SPEC_ID, files: [] })).toBe(false);
    const result = await tool.execute('skip', { specId: SPEC_ID }, undefined, vi.fn());
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Simplifier skipped: Git repository unavailable. The workflow is scorer-running. Call maestro_score_workflow next.',
      },
    ]);
    expect(result.details).toMatchObject({
      specId: SPEC_ID,
      skipped: true,
      phase: WORKFLOW_PHASES.SCORER_RUNNING,
    });
    expect(notify).toHaveBeenCalledWith(
      'Simplifier skipped: Git repository unavailable.',
      'warning',
    );
    expect(executeTask).not.toHaveBeenCalled();
    expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
      phase: WORKFLOW_PHASES.SCORER_RUNNING,
    });
    await expect(access(paths.getSimplifierHandoffPath(SPEC_ID))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('GIVEN a Git project ready for simplification WHEN the simplifier saves its report THEN one run uses its configured model and project and returns scorer-running with that report', async () => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createSimplifierWorkflow();
    await initTestGitRepository(repository.path);

    const { tool, notify, session, setStatus } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunSimplifierTool,
    });

    const sessionFile = join(repository.path, 'child.jsonl');
    await writeFile(sessionFile, '{}\n');
    const controller = new AbortController();
    vi.mocked(executeTask).mockImplementationOnce(async () => {
      expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
        phase: WORKFLOW_PHASES.SIMPLIFIER_RUNNING,
      });
      const theme = session.extensionRunner.createContext().ui.theme;
      expect(setStatus).toHaveBeenLastCalledWith(
        MAESTRO_STATUS_KEY,
        theme.fg('muted', `Maestro active · ${SPEC_ID.slice(0, 26)}... · `) +
          '🧹 ' +
          theme.fg('accent', 'Simplifier running'),
      );
      await completeSimplifierPass({
        config: TEST_CONFIG,
        paths,
        specId: SPEC_ID,
        handoff: {
          version: '1.0.0',
          specId: SPEC_ID,
          refactoredFiles: [],
          summary: 'No simplification needed',
          notes: [],
        },
      });

      return { text: 'Completed successfully', sessionFile };
    });
    const piToolProgressCallback = vi.fn<AgentToolUpdateCallback>();

    const result = await tool.execute(
      'simplify',
      { specId: SPEC_ID },
      controller.signal,
      piToolProgressCallback,
    );

    expect(piToolProgressCallback).toHaveBeenCalledWith({
      content: [{ type: 'text', text: 'Elapsed: 0m 0s' }],
      details: undefined,
    });

    const requests = vi.mocked(executeTask).mock.calls;

    expect(requests).toHaveLength(1);
    expect(requests[0][0]).toMatchObject({
      cwd: repository.path,
      model: TEST_CONFIG.simplifier.model,
      thinkingLevel: TEST_CONFIG.simplifier.thinking,
      prompt: expect.stringContaining(SPEC_ID),
    });
    expect(requests[0][0]).toMatchObject({
      prompt: expect.stringContaining(repository.path),
    });
    expect(result.details).toMatchObject({
      phase: WORKFLOW_PHASES.SCORER_RUNNING,
      handoff: { refactoredFiles: [], summary: 'No simplification needed' },
    });
    const input = vi.mocked(executeTask).mock.calls[0][0];
    expect(input.signal).toBe(controller.signal);
    expect(input.roleGuidance).toBe(
      await readFile(new URL('../../../agents/simplifier.md', import.meta.url), 'utf8'),
    );
    expect(input.additionalTools.map((tool) => tool.name)).toEqual([SIMPLIFIER_HANDOFF_TOOL.NAME]);
    expect(notify).toHaveBeenCalledWith(`Saved child session: ${sessionFile}`, 'info');
  });

  it('GIVEN a workflow in ready-for-builder WHEN simplification is requested THEN a phase error stops the call before any Git check or agent request', async () => {
    const { repository } = await createApprovedWorkflow();

    const extension = (pi: ExtensionAPI): void => {
      vi.spyOn(pi, 'exec').mockImplementation(() => {
        throw new Error('Git must not run');
      });
      registerRunSimplifierTool(pi);
    };

    const { tool } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension,
    });

    await expect(
      tool.execute('wrong-phase', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow('Simplifier run requires simplifier-running');
    expect(executeTask).not.toHaveBeenCalled();
  });
});

it.each([
  { failure: 'model error', message: 'Provider unavailable', interrupted: false },
  { failure: 'interruption', message: 'Child interrupted', interrupted: true },
  { failure: 'missing handoff', message: 'Simplifier protocol error', interrupted: false },
])(
  'GIVEN a simplifier $failure with a saved session WHEN execution stops THEN the path is displayed and the workflow stays simplifier-running without a handoff',
  async ({ failure, message, interrupted }) => {
    maestroSessionState.activate();
    maestroSessionState.setActiveSpecId(SPEC_ID);

    const { paths, repository } = await createSimplifierWorkflow();
    await initTestGitRepository(repository.path);

    const { tool, notify } = await piTestSessions.createRegisteredTool({
      cwd: repository.path,
      extension: registerRunSimplifierTool,
    });

    const sessionFile = join(repository.path, 'child.jsonl');
    await writeFile(sessionFile, '{}\n');
    const cause = new Error(message);

    if (interrupted) cause.name = 'AbortError';
    vi.mocked(executeTask).mockImplementationOnce(async () => {
      if (failure === 'missing handoff') return { text: 'Completed successfully', sessionFile };
      throw new TaskExecutionError({ cause, sessionFile });
    });
    await expect(
      tool.execute('failed-run', { specId: SPEC_ID }, undefined, vi.fn()),
    ).rejects.toThrow(message);
    expect(notify).toHaveBeenCalledExactlyOnceWith(`Saved child session: ${sessionFile}`, 'info');
    expect(executeTask).toHaveBeenCalledOnce();
    expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
      phase: WORKFLOW_PHASES.SIMPLIFIER_RUNNING,
    });
    await expect(access(paths.getSimplifierHandoffPath(SPEC_ID))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  },
);

it('GIVEN a simplifier execution error without a saved session WHEN execution stops THEN no session path is displayed', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);

  const { repository } = await createSimplifierWorkflow();
  await initTestGitRepository(repository.path);

  const { tool, notify } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: registerRunSimplifierTool,
  });

  vi.mocked(executeTask).mockRejectedValueOnce(
    new TaskExecutionError({ cause: new Error('Failed before saving') }),
  );
  await expect(tool.execute('failed-run', { specId: SPEC_ID }, undefined, vi.fn())).rejects.toThrow(
    'Failed before saving',
  );
  expect(notify).not.toHaveBeenCalled();
});

it('GIVEN disabled scoring and completed verification WHEN Git is unavailable for simplification THEN candidate-ready is saved without classification and scoring is reported skipped', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);
  const { paths, repository } = await createSimplifierWorkflow();
  const configPath = join(repository.path, '.pi/maestro.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, JSON.stringify({ ...config, scorer: { required: false } }));

  const { tool, session } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: (pi) => {
      vi.spyOn(pi, 'exec').mockResolvedValue({
        code: 1,
        stdout: '',
        stderr: 'No Git',
        killed: false,
        truncated: false,
      });
      registerRunSimplifierTool(pi);
    },
  });

  const classify = vi.spyOn(session.modelRuntime, 'classify');

  const result = await tool.execute('skip', { specId: SPEC_ID }, undefined, vi.fn());

  expect(result.details).toMatchObject({ phase: WORKFLOW_PHASES.CANDIDATE_READY, skipped: true });
  expect(await readWorkflowState(paths.getWorkflowPath(SPEC_ID))).toMatchObject({
    phase: WORKFLOW_PHASES.CANDIDATE_READY,
  });
  expect(classify).not.toHaveBeenCalled();
  expect(executeTask).not.toHaveBeenCalled();
  expect(result.content).toEqual([
    {
      type: 'text',
      text: expect.stringContaining('Report scoring as skipped in the final summary'),
    },
  ]);
});

it('GIVEN disabled scoring WHEN the simplifier completes in Git THEN candidate-ready is saved without classification and scoring is reported skipped', async () => {
  maestroSessionState.activate();
  maestroSessionState.setActiveSpecId(SPEC_ID);
  const { paths, repository } = await createSimplifierWorkflow();
  await initTestGitRepository(repository.path);
  const configPath = join(repository.path, '.pi/maestro.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, JSON.stringify({ ...config, scorer: { required: false } }));

  const { tool, session } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: registerRunSimplifierTool,
  });

  const { tool: childTool } = await piTestSessions.createRegisteredTool({
    cwd: repository.path,
    extension: (pi) => {
      pi.registerTool(recordSimplifierHandoffTool);
    },
  });

  const classify = vi.spyOn(session.modelRuntime, 'classify');
  vi.mocked(executeTask).mockImplementationOnce(async () => {
    const result = await childTool.execute('record', {
      specId: SPEC_ID,
      refactoredFiles: [],
      summary: 'No simplification needed',
      notes: [],
    });

    expect(result.details).toMatchObject({ phase: WORKFLOW_PHASES.CANDIDATE_READY });
    expect(result.content).toEqual([
      {
        type: 'text',
        text: 'Simplifier handoff saved. Workflow moved to candidate-ready. Stop now.',
      },
    ]);

    return { text: 'Saved' };
  });

  const result = await tool.execute('simplify', { specId: SPEC_ID }, undefined, vi.fn());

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
