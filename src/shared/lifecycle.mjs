import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fail } from './contract.mjs';

const JOURNAL_LIMIT = 65536;
const RECOVERY_REFUSAL_EXIT = 78;
const HANDLES_PER_GENERATION = 100_000_000;
export const MAX_BROWSER_GENERATION = 99;
const roles = new Set(['gateway', 'companion', 'browser']);
const stages = new Set(['starting', 'ready', 'spawn-error', 'ipc-lost', 'juggler-lost', 'exited', 'termination', 'fatal']);

export function lifecyclePaths(directory) {
  const root = path.join(directory, 'lifecycle');
  return { root, journal: path.join(root, 'events.jsonl'), permit: path.join(root, 'recoverable') };
}

function lifecycleFields({ pid, code, signal, recovering, teardownConfirmed, stderrBytes, origin, frames }) {
  return {
    ...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
    ...(Number.isSafeInteger(code) || code === null ? { code } : {}),
    ...(signal === null || (typeof signal === 'string' && /^SIG[A-Z0-9]{2,16}$/.test(signal)) ? { signal } : {}),
    ...(typeof recovering === 'boolean' ? { recovering } : {}),
    ...(typeof teardownConfirmed === 'boolean' ? { teardownConfirmed } : {}),
    ...(Number.isSafeInteger(stderrBytes) && stderrBytes >= 0 ? { stderrBytes } : {}),
    ...(['startup', 'uncaughtException', 'unhandledRejection'].includes(origin) ? { origin } : {}),
    ...(Array.isArray(frames) ? { frames: frames.filter(frame => typeof frame === 'string'
      && /^(?:mcp|companion(?:-camoufox)?)\.cjs:\d+:\d+$/.test(frame)).slice(0, 6) } : {}),
  };
}

export function recordLifecycle(journal, role, stage, fields = {}) {
  try {
    if (statSync(journal, { throwIfNoEntry: false })?.size >= JOURNAL_LIMIT) renameSync(journal, `${journal}.1`);
    const event = { at: Date.now(), role, stage, ...lifecycleFields(fields) };
    appendFileSync(journal, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  } catch {}
}

export async function recentLifecycle(journal) {
  try {
    const file = await lstat(journal);
    if (!file.isFile() || file.size > JOURNAL_LIMIT + 4096) return [];
    return (await readFile(journal, 'utf8')).trimEnd().split('\n').slice(-16).flatMap(line => {
      try {
        const { at, role, stage, ...fields } = JSON.parse(line);
        if (Number.isSafeInteger(at) && roles.has(role) && stages.has(stage)) {
          return [{ at, role, stage, ...lifecycleFields(fields) }];
        }
      } catch {}
      return [];
    });
  } catch { return []; }
}

export function fatalLifecycle(journal, error, origin) {
  try {
    const frames = [...(String(error?.stack ?? '').slice(0, 8192)
      .matchAll(/[/\\]((?:mcp|companion(?:-camoufox)?)\.cjs:\d+:\d+)\)?$/gm))].map(match => match[1]);
    recordLifecycle(journal, 'companion', 'fatal', { pid: process.pid, origin, frames });
  } catch {}
}

export function createRecoveryPermit(paths, connectionId, eligible) {
  mkdirSync(paths.root, { mode: 0o700 });
  if (eligible) writeFileSync(paths.permit, connectionId, { flag: 'wx', mode: 0o600 });
}

export function fenceRecovery(permit) {
  let fenced = false;
  return () => {
    if (fenced) return;
    try { unlinkSync(permit); }
    catch (error) {
      if (error?.code !== 'ENOENT') process.exit(RECOVERY_REFUSAL_EXIT);
    }
    fenced = true;
  };
}

export async function hasRecoveryPermit(permit, connectionId) {
  try {
    const info = await lstat(permit);
    return info.isFile() && info.size === connectionId.length && await readFile(permit, 'utf8') === connectionId;
  } catch { return false; }
}

export function recoverableExit(code) {
  return Number.isInteger(code) && ![0, RECOVERY_REFUSAL_EXIT, 90, 91].includes(code);
}

export function browserHandleSequence(generation) {
  const valid = Number.isInteger(generation) && generation >= 0 && generation <= MAX_BROWSER_GENERATION;
  let handle = (valid ? generation : 0) * HANDLES_PER_GENERATION;
  const limit = handle + HANDLES_PER_GENERATION;
  return () => {
    if (handle >= limit) fail('HANDLE_LIMIT', 'Browser handle budget exhausted');
    return ++handle;
  };
}
