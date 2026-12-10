import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { buildLazyfsMountArgs, resolveLazyfsPaths, isAllowedRedisPath, isCleanLazyfsExit, isMountpointAbsentExitCode } from '../src/lazyfs.mjs';

test('LazyFS source default is resolved from the current home directory, not a fixed username', () => {
  const paths = resolveLazyfsPaths({ home: '/home/example-user', env: {} });
  assert.equal(paths.source, '/home/example-user/.local/src/lazyfs-dpop-clean-shutdown');
  assert.equal(paths.binary, '/home/example-user/.local/src/lazyfs-dpop-clean-shutdown/lazyfs/build/lazyfs');
});

test('LAZYFS_SOURCE overrides the default checkout location', () => {
  const paths = resolveLazyfsPaths({ home: '/home/example-user', env: { LAZYFS_SOURCE: '/opt/lazyfs-pinned' } });
  assert.equal(paths.source, path.resolve('/opt/lazyfs-pinned'));
  assert.equal(paths.binary, path.join(path.resolve('/opt/lazyfs-pinned'), 'lazyfs', 'build', 'lazyfs'));
});

test('LazyFS mount allows the Docker daemon root user without allowing every local user', () => {
  const args = buildLazyfsMountArgs({ mountDir: '/run/trial/mnt', configFile: '/run/trial/lazyfs.toml', backingDir: '/run/trial/backing' });
  assert.ok(args.some((value, index) => value === '-o' && args[index + 1] === 'allow_root'));
  assert.ok(!args.includes('allow_other'));
});


test('Redis 7.4 multipart AOF base and incremental files are accepted for D2/D3', () => {
  assert.equal(isAllowedRedisPath('appendonlydir', 'D2'), true);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.1.base.rdb', 'D2'), true);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.1.incr.aof', 'D2'), true);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.manifest', 'D3'), true);
});

test('AOF artifacts are not accepted for non-AOF treatments or outside the exact Redis naming pattern', () => {
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.1.base.rdb', 'D0'), false);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.1.incr.aof', 'D1'), false);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.base.1.rdb', 'D2'), false);
  assert.equal(isAllowedRedisPath('appendonlydir/appendonly.aof.1.unknown.aof', 'D2'), false);
  assert.equal(isAllowedRedisPath('appendonlydir/unexpected.txt', 'D2'), false);
  assert.equal(isAllowedRedisPath('unexpected/appendonly.aof.1.base.rdb', 'D2'), false);
});


test('LazyFS graceful shutdown accepts only exit code 0 without a signal', () => {
  assert.equal(isCleanLazyfsExit({ code: 0, signal: null }), true);
  assert.equal(isCleanLazyfsExit({ code: 0, signal: null, pid: 1234 }), true);
  assert.equal(isCleanLazyfsExit({ code: null, signal: 'SIGABRT' }), false);
  assert.equal(isCleanLazyfsExit({ code: null, signal: 'SIGTERM' }), false);
  assert.equal(isCleanLazyfsExit({ code: 1, signal: null }), false);
  assert.equal(isCleanLazyfsExit({ code: null, signal: null, error: 'spawn failed' }), false);
  assert.equal(isCleanLazyfsExit(null), false);
});


test('util-linux mountpoint -q exit code 32 means the path is not a mount point', () => {
  assert.equal(isMountpointAbsentExitCode(32), true);
  assert.equal(isMountpointAbsentExitCode(0), false);
  assert.equal(isMountpointAbsentExitCode(1), false);
  assert.equal(isMountpointAbsentExitCode('ENOENT'), false);
  assert.equal(isMountpointAbsentExitCode(null), false);
});
