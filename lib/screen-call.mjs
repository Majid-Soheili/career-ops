/**
 * screen-call.mjs — one Haiku call through the Claude Code command line
 * (fork-only, feature/linkedin-scan). Uses the user's own `claude` login;
 * no API key, no SDK.
 *
 * Why these flags (measured 2026-11-19):
 * - cwd = a fresh temp dir: inside the repo, `claude -p` loads CLAUDE.md →
 *   AGENTS.md (~25K tokens) on every call.
 * - --safe-mode drops the user's plugins / skills / MCP servers, and
 *   --system-prompt replaces Claude Code's own prompt: fixed cost ~1K tokens.
 * - --tools "" removes every built-in tool. NOT --disallowedTools "*": that
 *   also blocks the StructuredOutput tool --json-schema answers through, and
 *   the model then falls back to free text over several turns.
 * The answer is the result's `structured_output`.
 */

import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveCliLaunch } from './agent-launch.mjs';

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MODEL = 'haiku';

export class ScreenCallError extends Error {
  constructor(message, { fatal = false } = {}) {
    super(message);
    this.name = 'ScreenCallError';
    /** true when retrying cannot help (command missing, not logged in). */
    this.fatal = fatal;
  }
}

/** The argument list, without the safe-mode flag when the installed CLI does not know it. */
export function haikuArgs({ system, message, schema, safeMode = true }) {
  return [
    '-p', message,
    '--model', MODEL,
    '--effort', 'low',
    '--system-prompt', system,
    '--json-schema', JSON.stringify(schema),
    '--tools', '',
    ...(safeMode ? ['--safe-mode'] : []),
    '--output-format', 'json',
  ];
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** One line on why a call failed. Never includes the arguments (they hold the postings). */
function describeFailure(err, timeoutMs) {
  if (err?.code === 'ETIMEDOUT') return new ScreenCallError(`claude timed out after ${timeoutMs / 1000} s`);
  if (err?.code === 'ENOENT') return new ScreenCallError('claude command not found', { fatal: true });
  const text = `${err?.stderr || ''}\n${err?.stdout || ''}`.replace(ANSI, '').trim();
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) || `exit ${err?.status ?? '?'}`;
  return new ScreenCallError(`claude failed: ${line.slice(0, 200)}`, { fatal: /log ?in|logged out|authenticat|credential/i.test(text) });
}

const unknownSafeMode = (err) => /safe-mode/.test(String(err?.stderr || '')) && /unknown|unrecognized|invalid/i.test(String(err?.stderr || ''));

let safeModeSupported = true;

/**
 * Run one call. Returns { output, inputTokens, outputTokens, costUsd, model }.
 * Throws ScreenCallError (fatal = no point retrying).
 * @param {{system: string, message: string, schema: object, timeoutMs?: number, spawn?: Function, bin?: string}} opts
 */
export function callHaiku({ system, message, schema, timeoutMs = DEFAULT_TIMEOUT_MS, spawn = execFileSync, bin = 'claude' }) {
  const cwd = mkdtempSync(join(tmpdir(), 'career-ops-screen-'));
  const run = (safeMode) => {
    const launch = resolveCliLaunch(bin, haikuArgs({ system, message, schema, safeMode }));
    return spawn(launch.command, launch.args, {
      cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, timeout: timeoutMs, killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
  let stdout;
  try {
    try {
      stdout = run(safeModeSupported);
    } catch (err) {
      if (!safeModeSupported || !unknownSafeMode(err)) throw err;
      safeModeSupported = false; // older CLI: same call once without it, and from now on
      stdout = run(false);
    }
  } catch (err) {
    throw describeFailure(err, timeoutMs);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
  return parseResult(stdout);
}

/** Parse `--output-format json` stdout. Exported for tests. */
export function parseResult(stdout) {
  let r;
  try {
    r = JSON.parse(stdout);
  } catch {
    throw new ScreenCallError('claude output is not JSON');
  }
  if (r.is_error) throw new ScreenCallError(`claude reported an error: ${String(r.result || r.subtype || '').slice(0, 200)}`);
  if (!r.structured_output || typeof r.structured_output !== 'object') {
    throw new ScreenCallError('no structured_output in the answer');
  }
  const u = r.usage || {};
  return {
    output: r.structured_output,
    inputTokens: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0),
    outputTokens: u.output_tokens || 0,
    costUsd: Number.isFinite(r.total_cost_usd) ? r.total_cost_usd : null,
    model: Object.keys(r.modelUsage || {})[0] || MODEL,
  };
}

/** Test hook: forget a remembered safe-mode fallback. */
export function resetSafeModeProbe() {
  safeModeSupported = true;
}
