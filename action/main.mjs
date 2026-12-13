import { appendFileSync } from 'node:fs';
import {
  InputError, decide, outputLines, parseInputs, renderSummary, requestScore, workflowCommand,
} from './score-check.mjs';

function appendIfConfigured(path, text) {
  if (path) appendFileSync(path, text);
}

async function run(env) {
  let inputs;
  try {
    inputs = parseInputs(env);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    console.log(workflowCommand('error', error.message));
    return 1;
  }
  const outcome = await requestScore(inputs);
  if (outcome.kind === 'scored') {
    appendIfConfigured(env.GITHUB_OUTPUT, outputLines(outcome.result, inputs));
    appendIfConfigured(env.GITHUB_STEP_SUMMARY, renderSummary(outcome.result, inputs));
  }
  const decision = decide(outcome, inputs);
  console.log(workflowCommand(decision.level, decision.message));
  return decision.exitCode;
}

process.exitCode = await run(process.env);
