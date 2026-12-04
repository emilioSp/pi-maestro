/**
 * Objective: Run and validate one foreground verifier pass for the owner session.
 * Used: When the owner invokes the run-verifier tool.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import { readVerifierHandoff } from '#artifacts/verifier-handoff/readVerifierHandoff.ts';
import type { VerifierHandoff } from '#artifacts/verifier-handoff/schema.ts';
import type { MaestroConfig } from '#config/schema.ts';
import { SPEC_ID_PATTERN } from '#ids/isValidSpecId.ts';
import { refreshMaestroStatus } from '#maestro/status/refreshMaestroStatus.ts';
import type { MaestroPaths } from '#MaestroPaths.ts';
import { executeRoleTask } from '#src/delegation/executeRoleTask.ts';
import { resolveToolRunContext } from '#tools/utils/resolveToolRunContext.ts';
import { WORKFLOW_ROLES } from '#workflow/roles.ts';
import { readWorkflowState } from '#workflow/state/readWorkflowState.ts';
import { WORKFLOW_PHASES, WORKFLOW_EVENTS, type WorkflowState } from '#workflow/state/schema.ts';
import { transitionWorkflow } from '#workflow/transitions.ts';
import { prepareVerifierRun } from '#workflow/verifier/prepareVerifierRun.ts';

export const RUN_VERIFIER_TOOL = {
  NAME: 'maestro_run_verifier',
  LABEL: 'Run Verifier',
  DESCRIPTION:
    'Run the verifier in the project directory for a completed builder candidate. The verifier runs in the foreground.',
} as const;

const RunVerifierToolParameters = Type.Object(
  {
    specId: Type.String({ pattern: SPEC_ID_PATTERN.source }),
  },
  { additionalProperties: false },
);

type VerifierTerminalPhase =
  | typeof WORKFLOW_PHASES.CANDIDATE_READY
  | typeof WORKFLOW_PHASES.SCORER_RUNNING
  | typeof WORKFLOW_PHASES.SIMPLIFIER_RUNNING
  | typeof WORKFLOW_PHASES.FINDING_DECISIONS;

type VerifierRunResult = {
  outcome: VerifierTerminalPhase;
  specId: string;
  phase: VerifierTerminalPhase;
  handoff: VerifierHandoff;
};

type ReadVerifierResultInput = {
  config: MaestroConfig;
  runningState: WorkflowState;
  paths: MaestroPaths;
  specId: string;
};

const readVerifierResult = async ({
  config,
  runningState,
  paths,
  specId,
}: ReadVerifierResultInput): Promise<VerifierRunResult> => {
  try {
    const state = await readWorkflowState(paths.getWorkflowPath(specId));

    if (state.specId !== specId) {
      throw new Error(`Workflow spec ID mismatch: expected "${specId}", found "${state.specId}".`);
    }

    if (state.phase === WORKFLOW_PHASES.VERIFIER_RUNNING) {
      throw new Error('The verifier returned without recording a valid terminal handoff.');
    }

    if (
      state.phase !== WORKFLOW_PHASES.SIMPLIFIER_RUNNING &&
      state.phase !== WORKFLOW_PHASES.SCORER_RUNNING &&
      state.phase !== WORKFLOW_PHASES.CANDIDATE_READY &&
      state.phase !== WORKFLOW_PHASES.FINDING_DECISIONS
    ) {
      throw new Error(`Verifier returned with unexpected workflow phase "${state.phase}".`);
    }

    const handoff = await readVerifierHandoff({
      path: await paths.getActiveVerifierHandoffPath(specId),
      specId,
    });

    const expectedPhase =
      handoff.findings.length > 0
        ? WORKFLOW_PHASES.FINDING_DECISIONS
        : transitionWorkflow({ state: runningState, event: WORKFLOW_EVENTS.VERIFIER_DONE, config })
            .phase;

    if (state.phase !== expectedPhase) {
      throw new Error(`Verifier handoff findings do not match workflow phase "${state.phase}".`);
    }

    return {
      specId,
      handoff,
      outcome: state.phase,
      phase: state.phase,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    throw new Error(`Verifier protocol error: ${message}.`, { cause: error });
  }
};

const formatVerifierResult = (result: VerifierRunResult): string => {
  if (result.outcome === WORKFLOW_PHASES.CANDIDATE_READY) {
    return `Verifier completed spec ${result.specId}. The workflow is candidate-ready. Simplifier and scoring skipped by configuration. Report scoring as skipped in the final summary.`;
  }

  if (result.outcome === WORKFLOW_PHASES.SCORER_RUNNING) {
    return `Verifier completed spec ${result.specId}. The workflow is scorer-running. Call maestro_score_workflow next. Simplifier skipped by configuration.`;
  }

  if (result.outcome === WORKFLOW_PHASES.SIMPLIFIER_RUNNING) {
    return `Verifier completed spec ${result.specId}. The workflow is simplifier-running. Call maestro_run_simplifier next with this specId, without another approval or verifier pass.`;
  }

  return `Verifier found ${result.handoff.findings.length} finding(s) for spec ${result.specId}. The workflow is waiting for owner decisions.`;
};

export const registerRunVerifierTool = (pi: ExtensionAPI): void => {
  pi.registerTool({
    name: RUN_VERIFIER_TOOL.NAME,
    label: RUN_VERIFIER_TOOL.LABEL,
    description: RUN_VERIFIER_TOOL.DESCRIPTION,
    executionMode: 'sequential',
    parameters: RunVerifierToolParameters,
    async execute(_toolCallId, { specId }, signal, piToolProgressCallback, context) {
      if (!piToolProgressCallback) throw new Error('Maestro requires a Pi tool progress callback.');

      const { paths, config } = await resolveToolRunContext(context.cwd);

      const run = await prepareVerifierRun({ config, paths, specId });
      await refreshMaestroStatus(context);

      await executeRoleTask({
        role: WORKFLOW_ROLES.VERIFIER,
        prompt: `Verify specId "${specId}" in the live project directory "${run.projectRoot}".`,
        cwd: run.projectRoot,
        model: config.verifier.model,
        thinkingLevel: config.verifier.thinking,
        signal,
        ui: context.ui,
        piToolProgressCallback,
      });

      const result = await readVerifierResult({ paths, specId, config, runningState: run.state });

      return {
        content: [{ type: 'text', text: formatVerifierResult(result) }],
        details: result,
      };
    },
  });
};
