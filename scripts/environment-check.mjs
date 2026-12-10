#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import { resolveLazyfsPaths, LAZYFS_COMMIT } from '../src/lazyfs.mjs';

const { source, binary } = resolveLazyfsPaths();

function git(args) {
  return execFileSync(
    'git',
    ['-C', source, ...args],
    { encoding: 'utf8' },
  ).trim();
}

const commit = git(['rev-parse', 'HEAD']);
const dirty = git(['status', '--porcelain=v1']);

if (commit !== LAZYFS_COMMIT) {
  throw new Error(
    `LazyFS commit mismatch: expected ${LAZYFS_COMMIT}, got ${commit}`,
  );
}

if (dirty) {
  throw new Error(`LazyFS working tree is dirty:\n${dirty}`);
}

accessSync(binary, constants.X_OK);
execFileSync('fusermount3', ['-V'], { stdio: 'ignore' });
execFileSync('mountpoint', ['--version'], { stdio: 'ignore' });
accessSync('/dev/fuse', constants.R_OK | constants.W_OK);

const fuseConf = readFileSync('/etc/fuse.conf', 'utf8');
const hasUserAllowOther = fuseConf
  .split('\n')
  .some((line) => line.trim() === 'user_allow_other');

if (!hasUserAllowOther) {
  throw new Error(
    '/etc/fuse.conf must contain an uncommented user_allow_other line '
    + 'for the allow_root mount',
  );
}

console.log(JSON.stringify({
  lazyfsSource: source,
  lazyfsBinary: binary,
  lazyfsCommit: commit,
  workingTree: 'clean',
  fuse: 'ready',
}, null, 2));
