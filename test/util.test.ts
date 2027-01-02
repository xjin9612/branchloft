import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseWslUnc } from '../src/util';

test('parseWslUnc：從 Windows 開啟的 WSL 路徑換成發行版與 Linux 路徑', () => {
  assert.deepEqual(parseWslUnc('\\\\wsl.localhost\\Ubuntu-26.04\\home\\me\\my repo'), { distro: 'Ubuntu-26.04', path: '/home/me/my repo' });
  assert.deepEqual(parseWslUnc('\\\\wsl$\\Debian\\srv'), { distro: 'Debian', path: '/srv' });
  assert.deepEqual(parseWslUnc('\\\\WSL.LOCALHOST\\Ubuntu'), { distro: 'Ubuntu', path: '/' });
  assert.deepEqual(parseWslUnc('//wsl.localhost/Ubuntu/home/me'), { distro: 'Ubuntu', path: '/home/me' });
});

test('parseWslUnc：一般路徑與其他網路路徑不算', () => {
  for (const p of ['C:\\work\\repo', '/home/me/wsl.localhost/x', '\\\\server\\share\\repo', '\\\\wsl.localhost.example\\x\\y', '\\\\wsl.localhost\\', '']) assert.equal(parseWslUnc(p), undefined, p);
});
