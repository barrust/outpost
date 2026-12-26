import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homeOrKnownCwd } from '../../src/git/known-cwd.js';
import { createInlineDeps, createSpawnDeps, jobRunVerdict } from '../../src/schedules/wiring.js';
import type { JobRecord, Step } from '../../src/work/work-types.js';
import { EnvelopeEnricherRegistry } from '../../src/schedules/schedule-envelope.js';
import type { WorkEngine } from '../../src/work/engine.js';
import type { SessionManager } from '../../src/session/session-manager.js';
import type { ProjectRegistry } from '../../src/storage/project-registry.js';
import type { WorktreeManager } from '../../src/git/worktree-manager.js';
import type { NativeHandlerRegistry } from '../../src/schedules/native-handlers.js';

// An empty registry + worktree list — so isKnownCwd() is always false and the only
// thing that can admit home is the home branch of homeOrKnownCwd.
const emptyRegistry = { list: () => [] } as unknown as ProjectRegistry;
const emptyWorktrees = { list: () => [] } as unknown as WorktreeManager;
const noNativeHandlers = { get: () => undefined } as unknown as NativeHandlerRegistry;

function inlineDeps() {
  return createInlineDeps(() => ({}), noNativeHandlers, emptyRegistry, emptyWorktrees);
}

describe('homeOrKnownCwd', () => {
  it('admits the home directory even when it is neither a project nor a worktree', () => {
    expect(homeOrKnownCwd(homedir(), emptyRegistry, emptyWorktrees)).toBe(true);
  });

  it('rejects a path that is neither home nor a known cwd', () => {
    expect(homeOrKnownCwd('/nope/not/a/known/path', emptyRegistry, emptyWorktrees)).toBe(false);
  });
});

describe('createInlineDeps.runScript', () => {
  it('runs a non-builtin script whose cwd is home (the real gate now matches /test)', async () => {
    // With no registered project or worktree, only the home branch lets this through —
    // proving a home-cwd script no longer throws the known-cwd error on a real cron fire.
    const { runScript } = inlineDeps();
    const r = await runScript!({ kind: 'script', script: 'true', cwd: homedir() }, { builtin: false });
    expect(r.outcome).toBe('ok');
  });

  it('rejects a non-builtin script whose cwd is neither home nor a known cwd', async () => {
    const { runScript } = inlineDeps();
    await expect(
      runScript!({ kind: 'script', script: 'true', cwd: '/nope/not/a/known/path' }, { builtin: false }),
    ).rejects.toThrow(/not your home directory/);
  });
});

describe('createSpawnDeps.spawnSkillSession', () => {
  let runtimeDir: string;
  beforeEach(() => { runtimeDir = mkdtempSync(join(tmpdir(), 'outpost-spawn-deps-')); });
  afterEach(() => { rmSync(runtimeDir, { recursive: true, force: true }); });

  function spawnWith(enrichEnv: (id: string) => Record<string, string>) {
    const spawned: Array<{ sessionId: string; env: Record<string, string> }> = [];
    const sessionManager = {
      spawnDetached: (sessionId: string, _cwd: string, env: Record<string, string>) => { spawned.push({ sessionId, env }); },
      sendTurn: () => {},
    } as unknown as SessionManager;
    const enrichers = new EnvelopeEnricherRegistry();
    enrichers.register('meta.improve-actions', () => ({ envelope: {}, cwd: runtimeDir, env: enrichEnv }));
    const deps = createSpawnDeps({
      engine: {} as unknown as WorkEngine,
      sessionManager,
      projectRegistry: emptyRegistry,
      worktreeManager: emptyWorktrees,
      runtimeDir,
      apiUrl: 'http://127.0.0.1:1',
      hookPort: 2,
      secret: 'real-secret',
      enrichers,
      recentLessons: () => [],
      runtimeFor: () => 'claude',
    });
    const { sessionId } = deps.spawnSkillSession!({
      skill: 'meta.improve-actions', scheduleId: 's1', scheduleName: 'Improve actions',
      trigger: { kind: 'cron', expr: '0 9 * * *' },
    }) as { sessionId: string };
    expect(spawned).toHaveLength(1);
    return { sessionId, spawned: spawned[0]! };
  }

  it('passes the enricher env, keyed on the new session id, to the session', () => {
    const { sessionId, spawned } = spawnWith((id) => ({ ACTION_EDIT_SESSION_ID: id }));
    expect(spawned.sessionId).toBe(sessionId);
    expect(spawned.env.ACTION_EDIT_SESSION_ID).toBe(sessionId);
  });

  it('does not let an enricher override the base keys', () => {
    const { spawned } = spawnWith(() => ({ DAEMON_AUTH: 'forged', OUTPOST_ENVELOPE: '/tmp/forged.json' }));
    expect(spawned.env.DAEMON_AUTH).toBe('real-secret');
    expect(spawned.env.OUTPOST_ENVELOPE).toBe(join(runtimeDir, 'schedule-runs', spawned.sessionId, 'envelope.json'));
  });
});

describe('jobRunVerdict', () => {
  const job = (state: JobRecord['state'], steps: Partial<Step>[], failure?: JobRecord['failure']) =>
    ({ id: 'j1', state, steps, ...(failure ? { failure } : {}) }) as unknown as JobRecord;

  // What submit_step_output stores: the action's output, JSON-encoded.
  const investigateOutput = JSON.stringify({
    findings: '## cloud-vault 2026-12-11\nHealthy: 1.39M requests, error rate 0.02% (baseline 0.03%).',
    evidence: [{ kind: 'datadog-logs', source: 'service:cloud-vault', summary: '1.39M requests' }],
    caveats: [],
  });

  it("reports a read.investigate step's findings instead of a bare Done", () => {
    const r = jobRunVerdict(job('done', [{ type: 'action', state: 'resolved', output: investigateOutput }]));
    expect(r).toEqual({
      outcome: 'ok',
      verdict: { summary: '## cloud-vault 2026-12-11\nHealthy: 1.39M requests, error rate 0.02% (baseline 0.03%).' },
    });
  });

  it('prefers a summary field and uses the last step that has readable output', () => {
    const r = jobRunVerdict(job('done', [
      { type: 'action', state: 'resolved', output: investigateOutput },
      { type: 'action', state: 'resolved', output: JSON.stringify({ summary: '3 stale branches deleted', findings: 'long detail' }) },
      { type: 'action', state: 'resolved', output: '' },
      { type: 'action', state: 'failed', output: JSON.stringify({ summary: 'not this one' }) },
    ]));
    expect(r.verdict.summary).toBe('3 stale branches deleted');
  });

  it('uses non-JSON or field-less output as text, capped at 4000 chars', () => {
    expect(jobRunVerdict(job('done', [{ type: 'action', state: 'resolved', output: '  plain text  ' }])).verdict.summary)
      .toBe('plain text');
    expect(jobRunVerdict(job('done', [{ type: 'action', state: 'resolved', output: JSON.stringify({ count: 3 }) }])).verdict.summary)
      .toBe('{"count":3}');
    expect(jobRunVerdict(job('done', [{ type: 'action', state: 'resolved', output: 'x'.repeat(5000) }])).verdict.summary)
      .toHaveLength(4000);
  });

  it('falls back to Done when no step produced output', () => {
    expect(jobRunVerdict(job('done', [{ type: 'orchestrated', state: 'resolved' }])).verdict.summary).toBe('Done');
  });

  it('keeps the failure reason for a job that did not finish', () => {
    expect(jobRunVerdict(job('failed', [], { reason: 'step 2 crashed' } as JobRecord['failure'])))
      .toEqual({ outcome: 'error', verdict: { summary: 'step 2 crashed' } });
    expect(jobRunVerdict(job('abandoned', [])).verdict.summary).toBe('Failed');
  });
});
