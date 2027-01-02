import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

function check(script: string, cwd: string, target: string) {
  const url = pathToFileURL(resolve('scripts', 'make-' + script + '.mjs')).href;
  // 攔截刪除，基準程式也不能真的移除目錄。
  const mock = `require('node:fs').rmSync = () => process.exit(42);
    require('node:module').syncBuiltinESMExports();
    import(${JSON.stringify(url)});`;
  const result = spawnSync(process.execPath, ['-e', mock, '--', 'script', ...(script === 'shelf-fixture' ? ['init'] : []), target, '--force'], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /目標/);
}

for (const script of ['large-repo', 'playground', 'shelf-fixture']) {
  test(script + ' 拒絕空路徑與目前目錄的別名', () => {
    const temp = mkdtempSync(join(tmpdir(), 'fixture-'));
    const dir = join(temp, 'current dir');
    mkdirSync(dir);
    check(script, dir, '');
    const alias = join(temp, 'alias');
    symlinkSync(dir, alias, 'junction');
    check(script, dir, alias);
  });
}

test('刪除 playground 前先核對 remotes 目標', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-'));
  const target = join(dir, 'playground');
  mkdirSync(target);
  mkdirSync(target + '-remotes');
  check('playground', target + '-remotes', target);
});
