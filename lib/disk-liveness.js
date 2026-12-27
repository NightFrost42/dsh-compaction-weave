import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

import { createDshReadSnapshot } from './dsh-snapshot.js';
import { createDiskLiveness } from './core/disk-liveness.js';

export { readWorkspaceInvocations, resolveRootAtSeq, renderDiskLivenessNotice } from './core/disk-liveness.js';

const disk = createDiskLiveness({ realpathSync, statSync, basename, dirname, isAbsolute, relative, resolve,
  windows: process.platform === 'win32' });
export const { resolvePathInsideWorkspace } = disk;

export function workspaceSnapshot(input, capabilities) {
  return input ? createDshReadSnapshot(input, { capabilities }) : null;
}

export function resolveSessionRootRecords(input, explicitRoots) {
  return disk.resolveSessionRootRecords(workspaceSnapshot(input), explicitRoots);
}

export function resolveSessionWorkspaceRoots(input, explicitRoots) {
  return disk.resolveSessionWorkspaceRoots(workspaceSnapshot(input), explicitRoots);
}

export function extractCandidatePaths({ session, snapshot, capabilities, ...options } = {}) {
  return disk.extractCandidatePaths({ ...options, snapshot: workspaceSnapshot(snapshot ?? session, capabilities) });
}

export function probeDiskLiveness({ session, snapshot, capabilities, ...options } = {}) {
  return disk.probeDiskLiveness({ ...options, snapshot: workspaceSnapshot(snapshot ?? session, capabilities) });
}
