// 同步：Fetch、Pull、Push 對話框（編輯器分頁）、Force Push、Push 到這裡為止、新分支（對應 docs/TESTING.md「同步」「Push 分頁」）
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./host');

let pg;
let app;
let page;
let api;
let web;
const remotes = () => `${pg}-remotes`;

before(async () => {
  pg = h.makePlayground();
  api = `${pg}/api-server`;
  web = `${pg}/web-app`;
  app = await h.launch(pg);
  page = app.page;
});
after(async () => app && (await app.close()));

const refresh = () => app.refreshLog();
const remoteHead = (repo, branch = 'main') => h.git(`${remotes()}/${repo}.git`, 'rev-parse', branch);

/** 按 Log 工具列的 Push…，回傳對話框分頁 */
async function openPush() {
  for (const p of app.calls.panels) if (!p.disposed) p.dispose();
  const n = app.calls.panels.length;
  await page.locator('.toolbar-group [title="Push…"]').click();
  await h.until(() => app.calls.panels.length > n);
  const d = await app.lastPanel();
  await d.page.waitForSelector('.push-repo');
  await d.page.waitForFunction(() => !document.querySelector('.push-main')?.disabled || document.querySelector('.push-warning'));
  return d;
}

test('Push 預覽後 HEAD 變動會重新預覽，不推送新提交', async () => {
  const d = await openPush();
  const prev = h.git(api, 'rev-parse', 'HEAD');
  const remote = remoteHead('api-server');
  const repo = app.calls.providers['branchloft.commit'].provider.getRepository((await app.api.repositories()).find((r) => r.name === 'api-server').root);
  const push = repo.pushTo;
  const sent = [];
  repo.pushTo = async (_, src) => { sent.push(src); };
  try {
    h.git(api, 'commit', '--allow-empty', '-qm', 'changed since preview');
    await d.page.locator('.push-main').click();
    await h.until(async () => sent.length || await d.page.locator('.push-commit', { hasText: 'changed since preview' }).count());
    assert.deepEqual(sent, []);
    assert.equal(remoteHead('api-server'), remote);
    const accepted = h.git(api, 'rev-parse', 'HEAD');
    await d.page.locator('.push-main').click();
    await h.until(() => sent.length > 0);
    assert.deepEqual(sent, [accepted]);
  } finally {
    repo.pushTo = push;
    h.git(api, 'reset', '--soft', prev);
    d.panel.dispose();
    await d.page.close();
  }
});

test('Push 切換提交等待時清除舊檔案，失敗後可以重試', async () => {
  const d = await openPush();
  const tree = d.page.locator('.push-files .tree-row');
  await tree.first().waitFor();
  const repo = app.calls.providers['branchloft.commit'].provider.getRepository((await app.api.repositories()).find((r) => r.name === 'api-server').root);
  const original = repo.getChangedFiles;
  let reject;
  repo.getChangedFiles = () => new Promise((_, fail) => { reject = fail; });
  const row = d.page.locator('.push-commit', { hasText: 'docs: describe key rotation' });
  try {
    await row.click();
    await h.until(() => !!reject);
    assert.equal(await tree.count(), 0);
    reject(new Error('read failed'));
    await h.until(async () => !(await d.page.locator('.push-files .loading').count()));
    repo.getChangedFiles = original;
    await row.click();
    await tree.first().waitFor();
  } finally {
    reject?.(new Error('read failed'));
    repo.getChangedFiles = original;
    d.panel.dispose();
    await d.page.close();
  }
});

test('Push 預覽截斷時沒有把部分清單標為全部', async () => {
  const repo = app.calls.providers['branchloft.commit'].provider.getRepository((await app.api.repositories()).find((r) => r.name === 'api-server').root);
  const original = repo.getPushPlan;
  repo.getPushPlan = async (...args) => ({ ...await original.apply(repo, args), total: 501 });
  try {
    const d = await openPush();
    assert.match(await d.page.locator('.push-files-title').innerText(), /2 of 501/);
    assert.match(await d.page.locator('.push-repo', { hasText: 'api-server' }).first().getAttribute('title'), /2 of 501/);
    d.panel.dispose();
    await d.page.close();
  } finally {
    repo.getPushPlan = original;
  }
});

test('Push 對話框：列出各 repo 的目標與待推 commit；點 commit 列出檔案', async () => {
  const d = await openPush();
  await h.eventually(async () => {
    const repos = await h.texts(d.page.locator('.push-repo'));
    const apiRow = repos.find((r) => r.includes('api-server') && !r.includes('shared'));
    assert.match(apiRow ?? '', /main → origin/);
    const subjects = await h.texts(d.page.locator('.push-commit-subject'));
    assert.ok(subjects.includes('feat(auth): rotate API keys') && subjects.includes('docs: describe key rotation'), subjects.join(' / '));
    // web-app 落後遠端：有警告
    assert.ok(await d.page.locator('.push-warning').count(), '遠端有本機沒有的 commit 時顯示警告');
  });
  // 只是落後、沒有 commit 要推的 web-app 預設不勾，Force Push 才不會蓋掉遠端的 commit
  const checked = (repo) => d.page.locator('.push-repo', { hasText: repo }).first().locator('input[type="checkbox"]').isChecked();
  assert.deepEqual([await checked('api-server'), await checked('web-app')], [true, false]);
  // 預設選取 repo 的全部 commit：右側是合併後的所有改動
  const fileTexts = async () => (await h.texts(d.page.locator('.push-files .tree-row'))).join(' ');
  await h.eventually(async () => {
    assert.equal(await d.page.locator('.push-files-title').innerText(), 'All 2 commits to push');
    assert.match(await fileTexts(), /auth\.md[\s\S]*rotate\.ts|rotate\.ts[\s\S]*auth\.md/);
  });
  // 雙擊檔案：diff 開在對話框旁邊，可在 diff 內切換其他檔案
  const diffs = () => app.calls.executed.filter(([c]) => c === 'vscode.diff');
  await d.page.locator('.push-files .tree-row', { hasText: 'auth.md' }).dblclick();
  await h.until(() => diffs().length === 1, '開 diff');
  assert.match(diffs()[0][3], /^auth\.md .* · 1\/2$/);
  assert.equal(diffs()[0][4].viewColumn, -2, '開在旁邊');
  await app.run('branchloft.diff.nextFile');
  assert.match(diffs()[1][3], /^rotate\.ts .* · 2\/2$/);
  assert.equal(diffs()[1][4].viewColumn, undefined, '切換時留在 diff 所在的群組');
  // Ctrl+點選取消其中一筆 → 只剩另一筆的檔案；點 repo 列又回到全部
  await d.page.locator('.push-commit', { hasText: 'feat(auth): rotate API keys' }).click({ modifiers: ['Control'] });
  await h.eventually(async () => assert.doesNotMatch(await fileTexts(), /rotate\.ts/));
  await d.page.locator('.push-repo', { hasText: 'api-server' }).first().click({ position: { x: 300, y: 8 } });
  await h.eventually(async () => assert.match(await fileTexts(), /rotate\.ts/));
  await d.page.locator('.push-commit', { hasText: 'docs: describe key rotation' }).click();
  // 檔案依目錄分組（與記錄右欄相同）；取消分組後變平鋪，並記住設定（下次開啟沿用）。
  // 點選前的清單也有 auth.md，要等到只剩這一筆的檔案
  await h.eventually(async () => {
    const files = await h.texts(d.page.locator('.push-files .tree-row'));
    assert.ok(files.some((r) => /auth\.md/.test(r)) && !files.some((r) => /rotate\.ts/.test(r)), files.join(' / '));
    assert.ok(files.some((r) => /^docs\b/.test(r)), '有 docs 資料夾列');
  });
  await d.page.locator('.push-files-toolbar [title="Group By"]').click();
  await h.menu(d.page, 'Directory');
  await h.eventually(async () => assert.ok((await h.texts(d.page.locator('.push-files .tree-row'))).every((r) => !/^docs\b/.test(r))));
  await h.until(() => app.ctx.globalState.get('branchloft.dialogPrefs')?.['fileGrouping.push']?.directory === false);
  await d.page.locator('.button.secondary', { hasText: 'Cancel' }).click();
  await h.until(() => d.panel.disposed);
  await d.page.close();
});

test('Push：web-app 被拒（遠端較新），api-server 推送成功；錯誤通知可開啟主控台', async () => {
  const before = remoteHead('api-server');
  const d = await openPush();
  // 失敗通知上按「Show Git Console」
  app.calls.consoleShown = false;
  app.calls.errorAnswers.push('Show Git Console');
  await d.page.locator('.push-repo', { hasText: 'web-app' }).first().locator('input[type="checkbox"]').check();
  await d.page.locator('.push-main').click();
  await h.until(() => remoteHead('api-server') !== before, 40000);
  assert.equal(remoteHead('api-server'), h.git(api, 'rev-parse', 'main'));
  await h.until(() => app.calls.errors.length > 0, 40000);
  assert.match(app.calls.errors.join('\n'), /web-app/);
  await h.until(() => app.calls.consoleShown, 5000);
  await d.page.close();
  await refresh();
});

test('Pull：落後的 web-app 拉到最新', async () => {
  app.calls.errors.length = 0;
  h.git(web, 'stash', '-q');
  await page.locator('.toolbar-group [title*="Pull"]').click();
  await h.until(() => h.git(web, 'rev-parse', 'main') === remoteHead('web-app'), 40000);
  h.git(web, 'stash', 'pop', '-q');
  await refresh();
});

test('Force Push（with lease）需確認，覆蓋遠端', async () => {
  // 遠端被別人推了新 commit，本機另有一筆
  h.remotePush(pg, 'api-server');
  h.git(api, 'fetch', '-q');
  h.git(api, 'commit', '-q', '--allow-empty', '-m', 'local only');
  await refresh();
  const d = await openPush();
  await d.page.locator('.push-caret').click();
  await d.page.locator('.menu-item', { hasText: 'Force Push' }).dispatchEvent('mousedown');
  await d.page.waitForSelector('.confirm-dialog');
  await d.page.locator('.confirm-dialog .button.danger').click();
  await h.until(() => h.git(`${remotes()}/api-server.git`, 'log', '-1', '--format=%s', 'main') === 'local only', 40000);
  await d.page.close();
  await refresh();
});

test('新分支：顯示 New 並在推送後設定 upstream；可改遠端分支名稱', async () => {
  h.git(api, 'stash', '-q', '-u');
  h.git(api, 'checkout', '-q', 'feature/rate-limit');
  await refresh();
  try {
    const d = await openPush();
    const apiRepo = d.page.locator('.push-repo', { hasText: 'rate-limit' }).first();
    assert.match(await apiRepo.innerText(), /New/);
    const input = apiRepo.locator('.push-branch');
    await input.fill('feature/rate-limit-v2');
    await input.press('Enter');
    // 新的預覽回來前 Push 停用
    await d.page.waitForFunction(() => !document.querySelector('.push-main').disabled);
    assert.equal(await d.page.locator('.push-branch').first().inputValue(), 'feature/rate-limit-v2');
    await d.page.locator('.push-main').click();
    await h.until(() => h.git(`${remotes()}/api-server.git`, 'branch', '--list', 'feature/rate-limit-v2') !== '', 40000);
    await h.until(() => h.git(api, 'rev-parse', '--abbrev-ref', 'feature/rate-limit@{upstream}') === 'origin/feature/rate-limit-v2');
    await d.page.close();
  } finally {
    // 失敗時也還原，避免影響後面的測試
    h.git(api, 'checkout', '-q', 'main');
    h.git(api, 'stash', 'pop', '-q');
    await refresh();
  }
});

test('改了遠端分支直接按 Ctrl+Enter：等新的目標生效，不推到原本的分支', async () => {
  h.git(api, 'commit', '-q', '--allow-empty', '-m', 'typed target');
  await refresh();
  const before = remoteHead('api-server');
  const d = await openPush();
  const input = d.page.locator('.push-repo', { hasText: 'api-server' }).first().locator('.push-branch');
  await input.fill('typed/target');
  await input.press('Control+Enter');
  await h.until(() => d.page.locator('.push-badge.new').count(), '重新預覽新的目標');
  await d.page.locator('.push-main').click();
  await h.until(() => h.git(`${remotes()}/api-server.git`, 'branch', '--list', 'typed/target') !== '', 40000);
  assert.equal(remoteHead('api-server'), before, 'main 沒有被推');
  await d.page.close();
  h.git(api, 'reset', '-q', '--soft', 'HEAD~1');
  h.git(api, 'branch', '--set-upstream-to=origin/main', '-q');
  await refresh();
});

test('分頁開著時本機分支退到遠端之前：不再勾選，Force Push 不會蓋掉遠端', async () => {
  h.git(web, 'fetch', '-q');
  h.git(web, 'stash', '-q');
  h.git(web, 'reset', '-q', '--hard', 'origin/main');
  h.git(web, 'commit', '-q', '--allow-empty', '-m', 'web only');
  await refresh();
  const before = remoteHead('web-app');
  const d = await openPush();
  const row = d.page.locator('.push-repo', { hasText: 'web-app' }).first().locator('input[type="checkbox"]');
  assert.equal(await row.isChecked(), true);
  h.git(web, 'reset', '-q', '--hard', 'origin/main~1');
  // 還沒重新預覽就送出
  await d.page.locator('.push-caret').click();
  await d.page.locator('.menu-item', { hasText: 'Force Push' }).dispatchEvent('mousedown');
  await h.until(() => app.calls.warnings.some((w) => /web-app: the local branch changed/.test(w)), '警告');
  assert.equal(remoteHead('web-app'), before);
  await d.page.close();
  h.git(web, 'reset', '-q', '--hard', 'origin/main');
  h.git(web, 'stash', 'pop', '-q');
  await refresh();
});

test('Push 到這裡為止：只推到選取的 commit', async () => {
  h.git(api, 'commit', '-q', '--allow-empty', '-m', 'second local');
  h.git(api, 'commit', '-q', '--allow-empty', '-m', 'third local');
  await refresh();
  const target = h.git(api, 'rev-parse', 'HEAD~1');
  for (const p of app.calls.panels) if (!p.disposed) p.dispose();
  await (await h.logRow(page, 'second local')).click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(page, 'Push All up to Here');
  await h.until(() => app.calls.panels.length > n);
  const d = await app.lastPanel();
  await h.eventually(async () => assert.deepEqual(await h.texts(d.page.locator('.push-commit-subject')), ['second local']));
  await d.page.locator('.push-main').click();
  await h.until(() => remoteHead('api-server') === target, 40000);
  await d.page.close();
});

test('Fetch：取得遠端新 commit', async () => {
  h.remotePush(pg, 'web-app');
  const remote = remoteHead('web-app');
  await page.locator('.vertical-toolbar [title="Fetch All Remotes"]').click();
  await h.until(() => h.git(web, 'rev-parse', 'origin/main') === remote, 40000);
});

test('Git 主控台：記錄會改變狀態的指令與失敗原因；指令可開啟主控台', async () => {
  const lines = app.calls.console.filter(([level]) => level === 'info' || level === 'error').map(([level, text]) => `${level} ${text}`);
  const all = lines.join('\n');
  assert.match(all, /info \[api-server\] git push/);
  assert.match(all, /info \[web-app\] git fetch/);
  // web-app 被拒的 push：error，含 git 的錯誤輸出
  assert.match(all, /error \[web-app\] git push[\s\S]*rejected/);
  // 只讀取的指令不出現在一般層級
  assert.doesNotMatch(all, /git log /);
  assert.ok(app.calls.console.some(([level, text]) => level === 'trace' && /git (log|status|for-each-ref)/.test(text)));
  app.calls.consoleShown = false;
  await app.run('branchloft.showConsole');
  assert.ok(app.calls.consoleShown);
});

test('沒有 webview 錯誤（Log、提交視窗、對話框分頁）', () => {
  assert.deepEqual(app.pageErrors(), []);
});
