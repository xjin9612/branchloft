// 從 Windows 直接開啟 WSL 資料夾時的提示：安裝 WSL 擴充功能、改到 WSL 開啟、不再顯示
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./host');

const WSL = '\\\\wsl.localhost\\Ubuntu-26.04\\home\\me\\repo';
const EXTENSION = 'ms-vscode-remote.remote-wsl';
const wslWarnings = (calls) => calls.warnings.filter((w) => w.includes('WSL'));

test('沒裝 WSL 擴充功能：按鈕打開延伸模組頁', async () => {
  const { calls } = await h.activate([WSL], { setup: (c) => c.warningAnswers.push('Install WSL Extension') });
  await h.until(() => calls.executed.some((c) => c[0] === 'workbench.extensions.search'));
  assert.match(wslWarnings(calls)[0], /Ubuntu-26\.04/);
  assert.deepEqual(calls.warningActions[0], ['Install WSL Extension', "Don't Show Again"]);
  assert.deepEqual(calls.executed.find((c) => c[0] === 'workbench.extensions.search')[1], `@id:${EXTENSION}`);
});

test('已安裝：在同一個視窗改到 WSL 開啟同一個資料夾', async () => {
  const { calls } = await h.activate([WSL], {
    config: { 'branchloft.language': 'zh-tw' },
    setup: (c) => {
      c.extensions.push(EXTENSION);
      c.warningAnswers.push('在 WSL 中重新開啟');
    },
  });
  await h.until(() => calls.executed.some((c) => c[0] === 'vscode.openFolder'));
  const [, uri, options] = calls.executed.find((c) => c[0] === 'vscode.openFolder');
  assert.deepEqual([uri.scheme, uri.authority, uri.path], ['vscode-remote', 'wsl+Ubuntu-26.04', '/home/me/repo']);
  assert.deepEqual(options, { forceReuseWindow: true });
});

test('多個資料夾沒有存成工作區檔案：不提供重新開啟', async () => {
  const { calls } = await h.activate(['/tmp', WSL], { setup: (c) => c.extensions.push(EXTENSION) });
  await h.until(() => calls.warningActions.length > 0);
  assert.deepEqual(calls.warningActions[0], ["Don't Show Again"]);
});

test('不再顯示之後，加入其他 WSL 資料夾也不提示', async () => {
  const { calls, ctx } = await h.activate([WSL], { setup: (c) => c.warningAnswers.push("Don't Show Again") });
  await h.until(() => ctx.workspaceState.keys().includes('wslPromptDismissed'));
  for (const l of calls.folderListeners) l();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(wslWarnings(calls).length, 1);
});

test('開啟失敗時顯示錯誤；之後仍可再提示', async () => {
  const { calls } = await h.activate([WSL], {
    setup: (c) => {
      c.extensions.push(EXTENSION);
      c.failCommands.push('vscode.openFolder');
      c.warningAnswers.push('Reopen in WSL');
    },
  });
  await h.until(() => calls.errors.some((e) => /Could not switch to WSL: vscode\.openFolder failed/.test(e)));
  for (const l of calls.folderListeners) l();
  await h.until(() => wslWarnings(calls).length === 2);
});

test('提示還開著時，工作區再變動也不重複跳出', async () => {
  const { calls } = await h.activate([WSL], { setup: (c) => c.warningAnswers.push(new Promise(() => {})) });
  await h.until(() => wslWarnings(calls).length === 1);
  for (const l of calls.folderListeners) l();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(wslWarnings(calls).length, 1);
});

test('一般資料夾不提示', async () => {
  const { calls } = await h.activate(['/tmp']);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(wslWarnings(calls), []);
});
