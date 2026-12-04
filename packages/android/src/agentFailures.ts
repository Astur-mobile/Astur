// How agent failures are classified, and when another route may be tried.
import type { NativeAgentMethod, NormalizedCapabilities } from '@astur-mobile/protocol';
import { AsturError } from '@astur-mobile/core';

export function warnAndroidAgentFallback(message: string): void {
  if (process.env.ASTUR_ANDROID_AGENT_QUIET === '1') {
    return;
  }

  console.warn(`[astur/android] ${message}`);
}

/**
 * Agent commands that only observe. When one of these loses its response it
 * is safe to ask again, by any route; every other command changes the device
 * and must never be repeated after an unknown outcome.
 */
export const READ_ONLY_AGENT_METHODS: ReadonlySet<NativeAgentMethod> = new Set<NativeAgentMethod>([
  'agent.ping',
  'tree.get',
  'element.find',
  'element.findAll',
  'element.findMany',
  'element.wait',
  'keyboard.state'
]);

export function isAgentCommandUnsupported(error: unknown): boolean {
  if (!(error instanceof AsturError)) {
    return false;
  }

  return error.code === 'NOT_IMPLEMENTED' || error.code === 'UNKNOWN_COMMAND';
}

/**
 * The agent turned the request away before running it (bad token, malformed
 * request, the host's budget already spent). Any other route would be refused
 * for the same reason, so none is tried.
 */
const AGENT_REFUSAL_CODES: ReadonlySet<string> = new Set(['UNAUTHORIZED', 'BAD_REQUEST', 'DEADLINE_EXCEEDED']);

/**
 * Answers the agent gives about the element itself, after waiting for it
 * within the action's timeout. They are the result of the action: acting on
 * the element some other way would wait again for nothing, or act on an
 * element the agent found was not actionable. None of them is reached after
 * input was sent.
 */
export const FINAL_ELEMENT_ACTION_CODES: ReadonlySet<string> = new Set([
  'ELEMENT_NOT_FOUND',
  'ELEMENT_NOT_VISIBLE',
  'ELEMENT_DISABLED',
  'ELEMENT_UNSTABLE',
  'ELEMENT_NOT_HITTABLE',
  'INVALID_SELECTOR',
  'INVALID_PARAMS'
]);

export function isAgentRefusedBeforeRunning(error: unknown): boolean {
  return error instanceof AsturError
    && agentExecuted(error) === false
    && AGENT_REFUSAL_CODES.has(error.code);
}

function agentExecuted(error: AsturError): boolean | undefined {
  return (error.details as { executed?: boolean } | undefined)?.executed;
}

/**
 * Whether the agent's failure guarantees nothing reached the app. Agents built
 * before `executed` was reported leave it out; for those only the final element
 * answers, which come before any input, count.
 */
export function agentSentNoInput(error: AsturError): boolean {
  return agentExecuted(error) === false || FINAL_ELEMENT_ACTION_CODES.has(error.code);
}

export function agentErrorCause(error: unknown): AsturError | undefined {
  const cause = error instanceof AsturError
    ? (error.details as { cause?: unknown } | undefined)?.cause
    : undefined;
  return cause instanceof AsturError ? cause : undefined;
}

export function agentCommandFailed(
  endpoint: string | undefined,
  method: NativeAgentMethod,
  cause: AsturError,
  options: { mayHaveActed?: boolean } = {}
): AsturError {
  const reason = `${cause.code}: ${cause.message}`;
  return new AsturError(
    'ANDROID_AGENT_COMMAND_FAILED',
    options.mayHaveActed
      ? `Android native agent command ${method} failed (${reason}) after it may already have reached the app, so Astur does not repeat it.`
      : `Android native agent command ${method} failed: ${reason}`,
    {
      endpoint,
      method,
      executed: agentExecuted(cause),
      cause
    },
    { retryable: !options.mayHaveActed }
  );
}

export function isAgentCommandFailure(error: unknown): boolean {
  if (!(error instanceof AsturError)) {
    return false;
  }

  return !isAgentTransportFailure(error);
}

function isAgentTransportFailure(error: AsturError): boolean {
  return error.code.startsWith('AGENT_') && !isAgentCommandUnsupported(error);
}

export function allowsLegacyFallback(
  capabilities: NormalizedCapabilities,
  reason: 'unsupported' | 'failure'
): boolean {
  if (capabilities.agent.mode === 'required') {
    return false;
  }

  switch (capabilities.agent.legacyFallback) {
    case 'never':
      return false;
    case 'on-unsupported-command':
      return reason === 'unsupported';
    case 'on-agent-failure':
      return true;
  }
}
