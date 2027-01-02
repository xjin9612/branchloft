// 原生 diff：從記錄開 diff、新增／刪除檔案、中文檔名、← → 切換、分頁標題的位置、提交視窗的可編輯 diff
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as vscode from 'vscode';
import { api, git, repoPath, sleep, test, until } from './harness';

const API = repoPath('api-server');
const hashOf = (subject: string) => git(API, 'log', '--all', '--format=%H', '--fixed-strings', `--grep=${subject}`, '-n1');

/** 目前使用中的 diff 分頁 */
function activeDiff(): { label: string; original: vscode.Uri; modified: vscode.Uri } | undefined {
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  return tab && tab.input instanceof vscode.TabInputTextDiff ? { label: tab.label, original: tab.input.original, modified: tab.input.modified } : undefined;
}
const text = async (uri: vscode.Uri) => (await vscode.workspace.openTextDocument(uri)).getText().replace(/\r\n/g, '\n');

test('記錄開 diff：新增的檔案左邊是空的；中文檔名的內容正確；標題有「位置/總數」', async () => {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const a = await api();
  await vscode.commands.executeCommand('branchloft.showCommit');
  await until(() => a.commitState(), '提交視窗載入變更');
  await a.openCommitDiff(API, hashOf('docs: API reference for orders'), 'docs/中文說明.md');
  const d = await until(() => activeDiff()?.modified.path.endsWith('中文說明.md') && activeDiff(), '開啟 中文說明.md 的 diff');
  assert.equal(await text(d.original), '');
  assert.equal(await text(d.modified), '# 訂單說明\n');
  assert.match(d.label, /· [12]\/2$/);
});

test('diff 的 ← → 切換同一個 commit 的其他檔案，標題的位置跟著變；到頭時停在原處', async () => {
  const before = activeDiff()!;
  // 檔案順序由 git 決定：目前在最後一個就先往前，在第一個就先往後
  const atLast = /· 2\/2$/.test(before.label);
  const [go, back] = atLast ? ['branchloft.diff.previousFile', 'branchloft.diff.nextFile'] : ['branchloft.diff.nextFile', 'branchloft.diff.previousFile'];
  await vscode.commands.executeCommand(go);
  const after = await until(() => activeDiff()?.modified.toString() !== before.modified.toString() && activeDiff(), '切換到另一個檔案');
  assert.match(after.label, atLast ? /· 1\/2$/ : /· 2\/2$/);
  // 已經在頭（或尾）：再往同一個方向不會換檔案
  await vscode.commands.executeCommand(go);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(activeDiff()?.modified.toString(), after.modified.toString());
  await vscode.commands.executeCommand(back);
  await until(() => activeDiff()?.modified.toString() === before.modified.toString(), '切回原本的檔案');
});

test('刪除的檔案：右邊是空的、左邊是刪除前的內容', async () => {
  const a = await api();
  await a.openCommitDiff(API, hashOf('chore: drop legacy script'), 'scripts/legacy.sh');
  const d = await until(() => activeDiff()?.original.path.endsWith('legacy.sh') && activeDiff(), '開啟 legacy.sh 的 diff');
  assert.equal(await text(d.modified), '');
  assert.match(await text(d.original), /echo legacy/);
});

test('提交視窗開的 diff：右邊是工作區的實際檔案（可直接編輯）', async () => {
  const a = await api();
  await a.openWorkingDiff(API, 'src/config.ts');
  const d = await until(() => activeDiff()?.modified.path.endsWith('config.ts') && activeDiff(), '開啟 config.ts 的 diff');
  assert.equal(d.modified.scheme, 'file');
  assert.match(d.label, /HEAD ↔ Working Tree/);
});

test('提交視窗的 diff：← → 切換其他變更；檔案清單選另一個檔案後切換過去', async () => {
  const before = activeDiff()!;
  const [, at, total] = /· (\d+)\/(\d+)$/.exec(before.label)!.map(Number);
  assert.ok(total > 1, before.label);
  const go = at === total ? 'branchloft.diff.previousFile' : 'branchloft.diff.nextFile';
  await vscode.commands.executeCommand(go);
  await until(() => activeDiff()?.label.endsWith(`· ${at === total ? at - 1 : at + 1}/${total}`), '切換到另一個變更');

  // 清單開啟時停在目前檔案；往下（最後一個會回到第一個）選另一個
  const from = activeDiff()!.label;
  const picking = vscode.commands.executeCommand('branchloft.diff.listFiles');
  await sleep(500);
  await vscode.commands.executeCommand('workbench.action.quickOpenSelectNext');
  await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
  await picking;
  const next = await until(() => activeDiff()?.label !== from && activeDiff(), '從清單切換到另一個檔案');
  assert.match(next.label, new RegExp(`· \\d+/${total}$`));
});

test('圖片的 diff：可在 diff 內切換到同一個 commit 的其他檔案，再切回來', async () => {
  const red = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/VscvDQAAAABJRU5ErkJggg==', 'base64');
  const blue = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNgYPj/HwADAgH/OSkZvgAAAABJRU5ErkJggg==', 'base64');
  // 直接寫入物件，不動到分支與工作區
  const run = (args: string[], input: Buffer | string) => execFileSync('git', args, { cwd: API, input, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } }).trim();
  const blob = (data: Buffer | string) => run(['hash-object', '-w', '--stdin'], data);
  const commit = (image: Buffer, text: string, ...parents: string[]) => run(['commit-tree', run(['mktree'], `100644 blob ${blob(image)}\ta.png\n100644 blob ${blob(text)}\tb.txt\n`), ...parents.flatMap((p) => ['-p', p]), '-m', 'image'], '');
  const hash = commit(blue, 'new\n', commit(red, 'old\n'));

  const a = await api();
  await a.openCommitDiff(API, hash, 'a.png');
  const label = () => vscode.window.tabGroups.activeTabGroup.activeTab?.label ?? '';
  await until(() => label().startsWith('a.png'), '開啟 a.png 的 diff');
  assert.match(label(), /· 1\/2$/);
  await vscode.commands.executeCommand('branchloft.diff.nextFile');
  await until(() => label().startsWith('b.txt'), '切換到 b.txt');
  await vscode.commands.executeCommand('branchloft.diff.previousFile');
  await until(() => label().startsWith('a.png'), '切回 a.png');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('diff 刪除後同名目錄不當作右側檔案，仍能切換', async () => {
  const a = await api();
  await vscode.commands.executeCommand('branchloft.showCommit');
  await until(() => a.commitState(), '提交視窗載入變更');
  const dir = vscode.Uri.file(API + '/config/db.yml');
  await vscode.workspace.fs.createDirectory(dir);
  try {
    await a.openWorkingDiff(API, 'config/db.yml');
    const d = await until(() => activeDiff()?.original.path.endsWith('db.yml') && activeDiff(), '開啟已刪除檔案');
    assert.equal(d.modified.scheme, 'branchloft');
    assert.equal(await text(d.modified), '');
    await vscode.commands.executeCommand(/· 1\//.test(d.label) ? 'branchloft.diff.nextFile' : 'branchloft.diff.previousFile');
    await until(() => activeDiff() && activeDiff()!.label !== d.label, '切換其他檔案');
  } finally {
    await vscode.workspace.fs.delete(dir);
  }
});
