// 提交視窗：勾選提交、逐段提交、跨 repo、Amend、捨棄、.gitignore、Changelist、分組、儲藏分頁、擱置（對應 docs/TESTING.md「提交視窗」「儲藏」「擱置」）
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./host');

let pg;
let app;
let cv;
let cvView;
let api;
let web;

before(async () => {
  pg = h.makePlayground();
  api = `${pg}/api-server`;
  web = `${pg}/web-app`;
  app = await h.launch(pg);
  cvView = await app.commitView();
  cv = cvView.page;
  await h.until(() => (cvView.posted.commitState ?? 0) > 0);
  await cv.waitForTimeout(300);
});
after(async () => app && (await app.close()));

const rows = () => h.texts(cv.locator('.commit-tree .tree-row'));
const fileRow = (name) => cv.locator('.commit-tree .tree-row:has(.status-letter)', { hasText: new RegExp(`^\\s*\\S*\\s*${name.replace(/\./g, '\\.')}`) }).first();
const box = (name) => fileRow(name).locator('input.commit-check');
/** 按重新整理並等 extension 送回新的狀態（Windows 上 git 較慢，不用固定等待時間） */
async function reload() {
  const n = cvView.posted.commitState ?? 0;
  await cv.locator('.commit-pane:not(.stash-pane) .commit-toolbar [title="Refresh"]').click();
  await h.until(() => (cvView.posted.commitState ?? 0) > n, 30000);
  await cv.waitForTimeout(200);
}
async function commit(message) {
  await cv.locator('.commit-message').fill(message);
  await cv.locator('.commit-actions .button.primary').click();
  await h.until(async () => (await cv.locator('.commit-message').inputValue()) === '', 40000);
  await reload();
}
const headFiles = (repo) => h.git(repo, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean);

test('載入提示：第一次載入在提交視窗頂端顯示 VS Code 的進度；之後的更新不顯示', async () => {
  const commitProgress = () => app.calls.progress.filter((l) => l?.viewId === 'branchloft.commit').length;
  assert.equal(commitProgress(), 1, JSON.stringify(app.calls.progress));
});

test('列出兩個 repo 的變更、未追蹤檔案；預設勾選變更、不勾未追蹤', async () => {
  const list = (await rows()).join(' / ');
  for (const s of ['Changes', 'api-server', 'web-app', 'config.ts', 'db.yml', 'index.ts', 'Login.tsx', 'Unversioned Files', 'todo.ts']) assert.ok(list.includes(s), `${s}：${list}`);
  assert.ok(await box('config.ts').isChecked());
  assert.ok(!(await box('todo.ts').isChecked()));
  assert.equal(await cv.locator('.commit-actions .button.primary').isDisabled(), true, '沒有訊息時提交停用');
  // 狀態字母：修改 M、刪除 D、未追蹤 U
  const letter = async (name) => fileRow(name).locator('.status-letter').innerText();
  assert.equal(await letter('config.ts'), 'M');
  assert.equal(await letter('db.yml'), 'D');
  assert.equal(await letter('todo.ts'), 'U');
});

test('索引持續鎖定時提交失敗，保留訊息與勾選', async (t) => {
  const message = cv.locator('.commit-message');
  const lock = path.join(api, '.git', 'index.lock');
  const head = h.git(api, 'rev-parse', 'HEAD');
  const names = ['config.ts', 'db.yml', 'index.ts', 'Login.tsx', 'todo.ts'];
  const checked = () => Promise.all(names.map((name) => box(name).isChecked()));
  const initial = await checked();
  t.after(async () => {
    await message.fill('');
    for (const [i, name] of names.entries()) await box(name).setChecked(initial[i]);
  });
  for (const name of names) await box(name).setChecked(name === 'todo.ts');
  const selected = await checked();
  await message.fill('keep draft');
  const n = cvView.posted.commitDone ?? 0;
  const errors = app.calls.errors.length;
  fs.writeFileSync(lock, 'external', { flag: 'wx' });
  try {
    await cv.locator('.commit-actions .button.primary').click();
    await h.until(() => (cvView.posted.commitDone ?? 0) > n, 30000);
    await reload();
    assert.equal(h.git(api, 'rev-parse', 'HEAD'), head);
    assert.match(app.calls.errors.slice(errors).join('\n'), /index\.lock/);
    assert.equal(await message.inputValue(), 'keep draft');
    assert.deepEqual(await checked(), selected);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'external');
  } finally {
    fs.unlinkSync(lock);
  }
});

/** 開過的 diff 標題（去掉括號內的 revision） */
const diffTitles = () => app.calls.executed.filter(([c]) => c === 'vscode.diff').map((a) => a[3].replace(/ \(.*\)/, ''));

test('diff 內切換檔案：依畫面順序走過兩個 repo 的變更，不含未追蹤檔案，不受收合影響；清單依 repo 與資料夾分組', async () => {
  const names = (await cv.locator('.commit-tree .tree-row:has(.status-letter)').evaluateAll((els) => els.map((e) => [e.querySelector('.tree-label').textContent, e.querySelector('.status-letter').textContent])))
    .filter(([, letter]) => letter !== 'U')
    .map(([name]) => name);
  assert.ok(names.includes('config.ts') && names.includes('Login.tsx') && !names.includes('todo.ts'), names.join(' / '));
  // 收合另一個 repo 後仍可切換過去
  const webRow = cv.locator('.commit-tree .tree-row', { hasText: 'web-app' }).first();
  await webRow.locator('.twisty').click();
  await h.until(async () => (await fileRow('Login.tsx').count()) === 0, '收合 web-app');
  const at = names.indexOf('config.ts');
  await fileRow('config.ts').dblclick();
  await h.until(() => diffTitles().at(-1) === `config.ts · ${at + 1}/${names.length}`, `標題有位置：${diffTitles().at(-1)}`);
  await webRow.locator('.twisty').click();

  app.calls.picks.push((x) => x.label.endsWith('Login.tsx'));
  await app.run('branchloft.diff.listFiles');
  const list = app.calls.quickPicks.at(-1);
  for (const s of ['— api-server / src', '— web-app / src/pages', '$(diff-modified) config.ts  Current file', '$(diff-removed) db.yml', '$(diff-modified) Login.tsx']) assert.ok(list.includes(s), `${s}：${list.join(' / ')}`);
  const login = names.indexOf('Login.tsx');
  assert.equal(diffTitles().at(-1), `Login.tsx · ${login + 1}/${names.length}`);
  await app.run('branchloft.diff.previousFile');
  assert.equal(diffTitles().at(-1), `${names[login - 1]} · ${login}/${names.length}`);
});

test('分組方式：模組讓 packages/sdk 成為獨立一組；平鋪', async () => {
  await cv.locator('.commit-pane:not(.stash-pane) .commit-toolbar [title="View Options"]').click();
  await h.menu(cv, 'Module');
  await cv.keyboard.press('Escape');
  await cv.waitForTimeout(200);
  assert.ok((await rows()).some((r) => /^sdk\b.*packages\/sdk/.test(r)), (await rows()).join(' / '));
  await cv.locator('.commit-pane:not(.stash-pane) .commit-toolbar [title="View Options"]').click();
  await h.menu(cv, 'Module');
  await h.menu(cv, 'Directory');
  await cv.keyboard.press('Escape');
  await cv.waitForTimeout(200);
  assert.ok(!(await rows()).some((r) => /^src\b/.test(r)), '平鋪時沒有資料夾列');
  await cv.locator('.commit-pane:not(.stash-pane) .commit-toolbar [title="View Options"]').click();
  await h.menu(cv, 'Directory');
  await cv.keyboard.press('Escape');
});

test('逐段提交：只提交 config.ts 的第一段；第二段留在工作區；內建暫存區不受影響', async () => {
  fs.writeFileSync(path.join(api, 'staged-by-me.txt'), 'x\n');
  h.git(api, 'add', 'staged-by-me.txt');
  await reload();
  await fileRow('config.ts').click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(cv, 'Select Changes to Commit');
  await h.until(() => app.calls.panels.length > n);
  const d = await app.lastPanel();
  await d.page.waitForSelector('.hunk');
  assert.equal(await d.page.locator('.hunk').count(), 2);
  await d.page.locator('.hunk input').nth(1).uncheck();
  await d.page.locator('.button.primary').click();
  await cv.waitForTimeout(1000);
  assert.deepEqual(await h.texts(cv.locator('.commit-partial')), ['1/2 changes']);
  // 只勾 config.ts（取消其他）
  for (const name of ['db.yml', 'index.ts', 'Login.tsx', 'staged-by-me.txt']) if (await box(name).isChecked()) await box(name).click();
  await commit('feat: port 8080');
  assert.deepEqual(headFiles(api), ['src/config.ts']);
  const committed = h.git(api, 'show', 'HEAD:src/config.ts');
  assert.match(committed, /port = 8080/);
  assert.doesNotMatch(committed, /debug/);
  assert.match(h.git(api, 'diff', 'HEAD', '--', 'src/config.ts'), /debug/);
  assert.match(h.git(api, 'diff', '--cached', '--name-only'), /staged-by-me\.txt/, '使用者自己暫存的檔案仍在暫存區');
  await d.page.close();
});

test('跨 repo 提交：各產生一個相同訊息的 commit', async () => {
  await reload();
  for (const name of ['config.ts', 'db.yml', 'index.ts', 'staged-by-me.txt']) if (await box(name).isChecked()) await box(name).click();
  if (!(await box('Login.tsx').isChecked())) await box('Login.tsx').click();
  if (!(await box('todo.ts').isChecked())) await box('todo.ts').click();
  await commit('chore: two repos');
  assert.equal(h.git(api, 'log', '-1', '--format=%s'), 'chore: two repos');
  assert.equal(h.git(web, 'log', '-1', '--format=%s'), 'chore: two repos');
  assert.deepEqual(headFiles(api), ['src/todo.ts']);
  assert.deepEqual(headFiles(web), ['src/pages/Login.tsx']);
});

test('Amend：帶入上一個訊息；只改訊息也會生效', async () => {
  await reload();
  for (let i = 0; i < 20 && (await cv.locator('.commit-tree input.commit-check:checked').count()) > 0; i++) {
    await cv.locator('.commit-tree input.commit-check:checked').first().click();
    await cv.waitForTimeout(100);
  }
  app.calls.picks.push((x) => x.label === 'api-server');
  await cv.locator('#commit-amend').check();
  await h.until(async () => (await cv.locator('.commit-message').inputValue()) === 'chore: two repos');
  const count = h.git(api, 'rev-list', '--count', 'HEAD');
  await commit('chore: two repos (amended)');
  assert.equal(h.git(api, 'log', '-1', '--format=%s'), 'chore: two repos (amended)');
  assert.equal(h.git(api, 'rev-list', '--count', 'HEAD'), count);
});

test('捨棄變更需確認；修改還原、新增檔案變回未追蹤', async () => {
  fs.writeFileSync(path.join(api, 'added.txt'), 'new\n');
  h.git(api, 'add', 'added.txt');
  await reload();
  await fileRow('db.yml').click();
  await fileRow('added.txt').click({ modifiers: ['Control'] });
  await fileRow('added.txt').click({ button: 'right' });
  await h.menu(cv, 'Rollback');
  await cv.waitForSelector('.confirm-dialog');
  await cv.locator('.confirm-dialog .button.danger').click();
  await h.until(() => fs.existsSync(path.join(api, 'config/db.yml')));
  assert.ok(fs.existsSync(path.join(api, 'added.txt')), '新增的檔案保留');
  assert.match(h.git(api, 'status', '--porcelain', '--', 'added.txt'), /^\?\?/);
});

test('加入 .gitignore：未追蹤檔案移到已忽略', async () => {
  await reload();
  await fileRow('added.txt').click({ button: 'right' });
  await h.menu(cv, 'Add to .gitignore');
  await h.until(() => fs.readFileSync(path.join(api, '.gitignore'), 'utf8').includes('/added.txt'));
  await reload();
  assert.ok(!(await rows()).some((r) => r.includes('added.txt')));
});

test('Changelist：新增並把檔案移過去', async () => {
  await reload();
  app.calls.inputs.push('UI work');
  await fileRow('index.ts').click({ button: 'right' });
  await cv.locator('.context-menu .menu-item', { hasText: 'Move to Another Changelist' }).hover();
  await cv.locator('.context-menu[data-level="1"] .menu-item', { hasText: 'New Changelist' }).dispatchEvent('mousedown');
  await h.until(async () => (await rows()).some((r) => r.startsWith('UI work')));
  const list = await rows();
  const idx = list.findIndex((r) => r.startsWith('UI work'));
  assert.ok(list.slice(idx).some((r) => r.includes('index.ts')), list.join(' / '));
});

test('儲藏分頁：列出 stash、檔案依分組顯示、未追蹤另列；刪除需確認且清單立即更新', async () => {
  await cv.locator('.commit-tab', { hasText: 'Stash' }).click();
  await cv.waitForTimeout(1000);
  const stashes = await h.texts(cv.locator('.stash-list .tree-row'));
  assert.ok(stashes.some((s) => s.startsWith('draft: new page')) && stashes.some((s) => s.startsWith('wip: refactor')), stashes.join(' / '));
  const files = await h.texts(cv.locator('.stash-files .tree-row'));
  assert.ok(files.some((f) => f.startsWith('Untracked Files')) && files.some((f) => f.includes('Draft.tsx')), files.join(' / '));
  await cv.locator('.stash-files .tree-row', { hasText: 'App.css' }).dblclick();
  // 儲藏的檔案（含未追蹤的 Draft.tsx）也可在 diff 內切換；開在目前的編輯器群組
  await h.until(() => diffTitles().at(-1) === 'App.css · 1/2', `標題有位置：${diffTitles().at(-1)}`);
  assert.equal(app.calls.executed.findLast(([c]) => c === 'vscode.diff')[4].viewColumn, undefined);
  await app.run('branchloft.diff.nextFile');
  assert.equal(diffTitles().at(-1), 'Draft.tsx · 2/2');

  await cv.locator('.stash-list .tree-row', { hasText: 'wip: refactor' }).click({ button: 'right' });
  await h.menu(cv, 'Drop…');
  await cv.waitForSelector('.confirm-dialog');
  await cv.locator('.confirm-dialog .button.danger').click();
  await h.until(async () => (await cv.locator('.stash-list .tree-row').count()) === stashes.length - 1);
  const left = h.git(web, 'stash', 'list').split('\n').filter(Boolean);
  assert.equal(left.length, 1);
  assert.match(left[0], /draft: new page/);
});

test('儲藏變更：從工具列儲藏 web-app 的修改', async () => {
  fs.appendFileSync(path.join(web, 'src/theme.ts'), '// tweak\n');
  app.calls.picks.push((x) => x.label === 'web-app', (x) => /Tracked/.test(x.label));
  app.calls.inputs.push('from ui test');
  await cv.locator('.stash-pane [title="Stash Changes…"]').click();
  await h.until(() => h.git(web, 'stash', 'list').includes('from ui test'));
  await h.until(async () => (await h.texts(cv.locator('.stash-list .tree-row'))).some((s) => s.startsWith('from ui test')));
});

test('儲藏分頁：繁中提示先處理 add -N，保留原檔與儲藏清單', async (t) => {
  const name = '預備 [1].txt';
  fs.writeFileSync(path.join(web, name), 'later\n');
  h.git(web, 'add', '-N', '--', name);
  t.after(() => {
    h.git(web, 'restore', '--staged', '--', name);
    fs.unlinkSync(path.join(web, name));
    delete app.calls.config['branchloft.language'];
  });
  const before = h.git(web, 'stash', 'list');
  const errors = app.calls.errors.length;
  app.calls.config['branchloft.language'] = 'zh-tw';
  app.calls.picks.push((x) => x.label === 'web-app', (x) => !x.untracked && !x.keepIndex);
  app.calls.inputs.push('test');
  await cv.locator('.stash-pane [title="Stash Changes…"]').click();
  await h.until(() => app.calls.errors.length > errors);
  assert.match(app.calls.errors.at(-1), /git add -N.*預備 \[1\].txt.*請先.*git add.*git restore --staged/);
  assert.equal(h.git(web, 'stash', 'list'), before);
  assert.match(h.git(web, 'status', '--porcelain=v2', '--', name), /^1 \.A /);
  assert.equal(fs.readFileSync(path.join(web, name), 'utf8'), 'later\n');
});

test('擱置：跨兩個 repo 選取的檔案擱置成同一筆（不在 stash 清單）；保留工作目錄的版本檔案留著', async () => {
  const shelfRefs = (dir) => h.git(dir, 'for-each-ref', '--format=%(refname)', 'refs/branchloft/shelf/').split('\n').filter(Boolean);
  const stashesBefore = h.git(web, 'stash', 'list');
  fs.writeFileSync(path.join(api, 'shelf-a.txt'), 'a\n');
  fs.writeFileSync(path.join(web, 'shelf-b.txt'), 'b\n');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  await fileRow('shelf-a.txt').click();
  await fileRow('shelf-b.txt').click({ modifiers: ['Control'] });
  const shelved = shelfChanged();
  app.calls.inputs.push('ui shelf');
  await fileRow('shelf-b.txt').click({ button: 'right' });
  await h.menu(cv, 'Shelve Changes…');
  await shelved('擱置');
  assert.ok(!fs.existsSync(path.join(api, 'shelf-a.txt')) && !fs.existsSync(path.join(web, 'shelf-b.txt')), '兩個 repo 的檔案都被擱置');
  const [refA] = shelfRefs(api);
  assert.ok(refA, 'api-server 有 shelf');
  assert.deepEqual(shelfRefs(web), [refA], '兩個 repo 共用同一個 id');
  assert.match(h.git(api, 'log', '-1', '--format=%s', refA), /shelf:\S+ ui shelf$/);
  assert.equal(h.git(web, 'stash', 'list'), stashesBefore, 'stash 清單不變');

  // 保留工作目錄：檔案還在，多一筆 shelf
  fs.writeFileSync(path.join(api, 'shelf-c.txt'), 'c\n');
  await reload();
  const kept = shelfChanged();
  app.calls.inputs.push('keep copy');
  await fileRow('shelf-c.txt').click({ button: 'right' });
  await h.menu(cv, 'Shelve Changes, Keep in Working Tree…');
  await kept('擱置並保留');
  assert.equal(shelfRefs(api).length, 2, '多一筆 shelf');
  assert.ok(fs.existsSync(path.join(api, 'shelf-c.txt')), '檔案保留');
});

test('擱置分頁：清單、檔案依 repo 分組、diff；取回對話框（預先勾選、移除取回的檔案、保留）、改名、多選刪除', async () => {
  const shelfRefs = (dir) => h.git(dir, 'for-each-ref', '--format=%(refname)', 'refs/branchloft/shelf/').split('\n').filter(Boolean);
  const shelfRow = (name) => cv.locator('.shelf-list .tree-row', { hasText: name });
  const dialogFiles = () => h.texts(cv.locator('.unshelve-dialog .unshelve-file'));
  const checkedFiles = () => cv.locator('.unshelve-dialog .unshelve-file input:checked').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await cv.locator('.shelf-list .tree-row').count()) === 2, '兩筆擱置');
  assert.deepEqual(await h.texts(cv.locator('.shelf-list .tree-row .tree-label')), ['keep copy', 'ui shelf'], '新的在前');
  assert.match(await shelfRow('ui shelf').innerText(), /2 repositories/);

  // 檔案依 repo 分組；雙擊開 diff
  await shelfRow('ui shelf').click();
  await h.eventually(async () => {
    const files = (await h.texts(cv.locator('.shelf-pane .stash-files .tree-row'))).join(' / ');
    for (const x of ['api-server', 'web-app', 'shelf-a.txt', 'shelf-b.txt']) assert.ok(files.includes(x), files);
  });
  await cv.locator('.shelf-pane .stash-files .tree-row', { hasText: 'shelf-a.txt' }).dblclick();
  await h.until(() => diffTitles().at(-1) === 'shelf-a.txt · 1/2', `標題有位置：${diffTitles().at(-1)}`);
  await app.run('branchloft.diff.nextFile');
  assert.equal(diffTitles().at(-1), 'shelf-b.txt · 2/2', '切換到另一個 repo 的檔案');

  // 從檔案右鍵取回：對話框只預先勾選這個檔案；取回後該檔案從擱置移除（web-app 沒有剩下的檔案，整筆移除）
  await cv.locator('.shelf-pane .stash-files .tree-row', { hasText: 'shelf-b.txt' }).click({ button: 'right' });
  await h.menu(cv, 'Unshelve…');
  await cv.waitForSelector('.unshelve-dialog');
  assert.equal((await dialogFiles()).length, 2, `對話框列出全部檔案：${(await dialogFiles()).join(' / ')}`);
  assert.deepEqual(await checkedFiles(), ['shelf-b.txt'], '只預先勾選右鍵的檔案');
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => fs.existsSync(path.join(web, 'shelf-b.txt')), 'web-app 的檔案取回');
  await h.until(() => shelfRefs(web).length === 0, 'web-app 的部分移除');
  await h.until(async () => !/2 repositories/.test(await shelfRow('ui shelf').innerText()), '清單更新');

  // 雙擊整筆開對話框；取消「從擱置移除」：檔案取回、擱置保留
  await shelfRow('ui shelf').dblclick();
  await cv.waitForSelector('.unshelve-dialog');
  assert.deepEqual(await checkedFiles(), ['shelf-a.txt']);
  await cv.locator('#unshelve-remove').uncheck();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => fs.existsSync(path.join(api, 'shelf-a.txt')), 'api-server 的檔案取回');
  await cv.waitForTimeout(300);
  assert.equal(shelfRefs(api).length, 2, '保留在擱置中');

  // Esc 關閉對話框，不取回
  await shelfRow('ui shelf').dblclick();
  await cv.waitForSelector('.unshelve-dialog');
  await cv.keyboard.press('Escape');
  assert.equal(await cv.locator('.unshelve-dialog').count(), 0);

  // 改名
  app.calls.inputs.push('renamed shelf');
  await shelfRow('ui shelf').click({ button: 'right' });
  await h.menu(cv, 'Rename…');
  await h.until(async () => (await shelfRow('renamed shelf').count()) === 1, '改名');

  // 多選兩筆一起刪除（需確認）；多選時取回停用
  await shelfRow('keep copy').click();
  await shelfRow('renamed shelf').click({ modifiers: ['Control'] });
  await shelfRow('renamed shelf').click({ button: 'right' });
  assert.equal(await cv.locator('.context-menu .menu-item:not(.disabled)', { hasText: 'Unshelve 2 Entries…' }).count(), 1, '多選時可依序取回');
  await h.menu(cv, 'Delete 2 Entries…');
  await cv.waitForSelector('.confirm-dialog');
  await cv.locator('.confirm-dialog .button.danger').click();
  await h.until(async () => (await cv.locator('.shelf-list .tree-row').count()) === 0, '全部刪除');
  assert.equal(shelfRefs(api).length, 0);
  for (const f of [path.join(api, 'shelf-a.txt'), path.join(api, 'shelf-c.txt'), path.join(web, 'shelf-b.txt')]) fs.rmSync(f, { force: true });
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
});

/** 回傳等待函式：等接下來第 times 次「擱置有變動」的通知（擱置、取回等操作做完才會送出） */
function shelfChanged(times = 1) {
  const n = cvView.posted.shelfChanged ?? 0;
  return (label) => h.until(() => (cvView.posted.shelfChanged ?? 0) >= n + times, label);
}

/** 關閉開著的對話框並刪除所有擱置：測試失敗時不影響後面的測試 */
async function clearShelves() {
  await cv.keyboard.press('Escape');
  for (const dir of [api, web]) for (const ref of shelfRefsOf(dir)) h.git(dir, 'update-ref', '-d', ref);
}

test('擱置匯出／匯入 patch：跨 repo 匯出成各 repo 一個檔；匯入後判斷 repo 並成為一筆擱置', async (t) => {
  t.after(clearShelves);
  const shelfRefs = (dir) => h.git(dir, 'for-each-ref', '--format=%(refname)', 'refs/branchloft/shelf/').split('\n').filter(Boolean);
  const shelfRow = (name) => cv.locator('.shelf-list .tree-row', { hasText: name });
  const out = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'branchloft-patch-'));
  fs.writeFileSync(path.join(api, 'patch-a.txt'), 'pa\n');
  fs.writeFileSync(path.join(web, 'patch-b.txt'), 'pb\n');
  await reload();
  await fileRow('patch-a.txt').click();
  await fileRow('patch-b.txt').click({ modifiers: ['Control'] });
  app.calls.inputs.push('patch me');
  await fileRow('patch-b.txt').click({ button: 'right' });
  await h.menu(cv, 'Shelve Changes…');
  await h.until(() => shelfRefs(api).length === 1 && shelfRefs(web).length === 1, '擱置');

  // 匯出：兩個 repo，選資料夾，每個 repo 一個檔
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await shelfRow('patch me').count()) === 1, '清單');
  app.calls.dialogs.push(out);
  await shelfRow('patch me').click({ button: 'right' });
  await h.menu(cv, 'Export Patch…');
  const files = ['patch me-api-server.patch', 'patch me-web-app.patch'].map((f) => path.join(out, f));
  await h.until(() => files.every((f) => fs.existsSync(f)), '匯出兩個檔');
  assert.match(fs.readFileSync(files[0], 'utf8'), /patch-a\.txt/);

  const provider = app.calls.providers['branchloft.commit'];
  const repoName = provider.repoName;
  const same = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'branchloft-same-'));
  try {
    provider.repoName = () => 'app';
    app.calls.dialogs.push(same);
    const id = path.basename(shelfRefs(api)[0]);
    await provider.exportShelf(id);
    const patches = fs.readdirSync(same).map((file) => fs.readFileSync(path.join(same, file), 'utf8'));
    assert.equal(patches.length, 2);
    assert.ok(patches.some((p) => p.includes('patch-a.txt')));
    assert.ok(patches.some((p) => p.includes('patch-b.txt')));
  } finally {
    provider.repoName = repoName;
  }

  // 刪除擱置後再匯入：只有新檔的 patch 需分別選 repo，成為一筆跨兩個 repo 的擱置，不動工作區
  await shelfRow('patch me').click({ button: 'right' });
  await h.menu(cv, 'Delete…');
  await cv.waitForSelector('.confirm-dialog');
  const deleted = shelfChanged();
  await cv.locator('.confirm-dialog .button.danger').click();
  await deleted('刪除');
  assert.deepEqual([...shelfRefs(api), ...shelfRefs(web)], []);
  app.calls.dialogs.push(files);
  app.calls.picks.push((r) => r.label === 'api-server', (r) => r.label === 'web-app');
  app.calls.inputs.push('imported');
  await cv.locator('.shelf-pane [title="Import Patches…"]').click();
  await h.until(async () => (await shelfRow('imported').count()) === 1, '匯入');
  assert.match(await shelfRow('imported').innerText(), /2 repositories/);
  assert.ok(!fs.existsSync(path.join(api, 'patch-a.txt')), '匯入不動工作區');
  assert.equal(shelfRefs(api).length, 1);
  assert.equal(shelfRefs(web).length, 1);
  assert.equal(h.git(api, 'show', shelfRefs(api)[0] + ':patch-a.txt'), 'pa');
  assert.equal(h.git(web, 'show', shelfRefs(web)[0] + ':patch-b.txt'), 'pb');

  await shelfRow('imported').click({ button: 'right' });
  await h.menu(cv, 'Delete…');
  await cv.waitForSelector('.confirm-dialog');
  const cleared = shelfChanged();
  await cv.locator('.confirm-dialog .button.danger').click();
  await cleared('清除');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
});

test('多筆擱置依序取回：由舊到新逐筆開對話框；中途取消時剩下的保留並提示', async (t) => {
  t.after(clearShelves);
  const shelfRefs = (dir) => h.git(dir, 'for-each-ref', '--format=%(refname)', 'refs/branchloft/shelf/').split('\n').filter(Boolean);
  const shelfRow = (name) => cv.locator('.shelf-list .tree-row', { hasText: name });
  const shelveFile = async (file, name) => {
    fs.writeFileSync(path.join(api, file), `${file}\n`);
    await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
    await reload();
    app.calls.inputs.push(name);
    const done = shelfChanged();
    await fileRow(file).click({ button: 'right' });
    await h.menu(cv, 'Shelve Changes…');
    await done(`擱置 ${file}`);
  };
  const header = () => cv.locator('.unshelve-dialog .push-header').innerText();
  const pickBoth = async (a, b) => {
    await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
    await h.until(async () => (await shelfRow(a).count()) === 1 && (await shelfRow(b).count()) === 1, '清單');
    await shelfRow(a).click();
    await shelfRow(b).click({ modifiers: ['Control'] });
    await shelfRow(b).click({ button: 'right' });
    await h.menu(cv, 'Unshelve 2 Entries…');
    await cv.waitForSelector('.unshelve-dialog');
  };

  await shelveFile('seq-1.txt', 'first');
  await shelveFile('seq-2.txt', 'second');
  await pickBoth('first', 'second');
  assert.match(await header(), /first.*\(1\/2\)/, '由舊到新');
  const both = shelfChanged(2);
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(async () => (await cv.locator('.unshelve-dialog').count()) === 1 && /second.*\(2\/2\)/.test(await header()), '接著開第二筆');
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => fs.existsSync(path.join(api, 'seq-1.txt')) && fs.existsSync(path.join(api, 'seq-2.txt')), '兩筆都取回');
  await both('兩筆都移除');
  assert.equal(shelfRefs(api).length, 0);

  // 中途取消：第一筆就取消 → 兩筆都保留，提示沒有取回
  fs.rmSync(path.join(api, 'seq-1.txt'));
  fs.rmSync(path.join(api, 'seq-2.txt'));
  await shelveFile('seq-3.txt', 'third');
  await shelveFile('seq-4.txt', 'fourth');
  await pickBoth('third', 'fourth');
  const warnings = app.calls.warnings.length;
  await cv.locator('.unshelve-dialog .dialog-cancel').click();
  await h.until(() => app.calls.warnings.slice(warnings).some((w) => /2 shelved entries were not unshelved/.test(w)), '提示沒有取回');
  assert.equal(await cv.locator('.unshelve-dialog').count(), 0, '不再開下一筆');
  assert.equal(shelfRefs(api).length, 2);
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
});

// ---------- 擱置：部分段落、暫存區、changelist、已存在、衝突、匯入選 repo ----------

const shelfRefsOf = (dir) => h.git(dir, 'for-each-ref', '--format=%(refname)', 'refs/branchloft/shelf/').split('\n').filter(Boolean);
const shelfRowOf = (name) => cv.locator('.shelf-list .tree-row', { hasText: name });
/** 在 api-server 建立並提交一個檔案（只提交這個路徑，不動其他暫存） */
function commitFile(file, content) {
  fs.writeFileSync(path.join(api, file), content);
  h.git(api, 'add', '--', file);
  h.git(api, 'commit', '-q', '-m', `add ${file}`, '--', file);
}
async function shelveRows(files, name, keep = false) {
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  await fileRow(files[0]).click();
  for (const f of files.slice(1)) await fileRow(f).click({ modifiers: ['Control'] });
  const done = shelfChanged();
  app.calls.inputs.push(name);
  await fileRow(files[files.length - 1]).click({ button: 'right' });
  await h.menu(cv, keep ? 'Shelve Changes, Keep in Working Tree…' : 'Shelve Changes…');
  await done(`擱置 ${name}`);
}
async function openUnshelve(name) {
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await shelfRowOf(name).count()) === 1, `清單有 ${name}`);
  await shelfRowOf(name).dblclick();
  await cv.waitForSelector('.unshelve-dialog');
}

test('取消追蹤後只選任一列會提示，雙選可擱置並取回', async (t) => {
  const name = 'untrack.txt';
  commitFile(name, 'base\n');
  t.after(async () => {
    await clearShelves();
    h.git(api, 'checkout', 'HEAD', '--', name);
  });
  h.git(api, 'rm', '--cached', name);
  fs.writeFileSync(path.join(api, name), 'mine\n');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  const rows = cv.locator('.commit-tree .tree-row:has(.status-letter)', { hasText: name });
  assert.equal(await rows.count(), 2);
  const shelve = async (row) => {
    const done = shelfChanged();
    app.calls.inputs.push('paired files');
    await row.click({ button: 'right' });
    await h.menu(cv, 'Shelve Changes…');
    await done('擱置同名項目');
  };
  for (const row of [rows.first(), rows.last()]) {
    await row.click();
    const n = app.calls.errors.length;
    await shelve(row);
    assert.match(app.calls.errors.slice(n).join('\n'), /select.*untrack\.txt/i);
    assert.equal(shelfRefsOf(api).length, 0);
  }
  await rows.first().click();
  await rows.last().click({ modifiers: ['Control'] });
  await shelve(rows.last());
  await openUnshelve('paired files');
  const done = shelfChanged();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await done('取回同名項目');
  assert.equal(fs.readFileSync(path.join(api, name), 'utf8'), 'mine\n');
  assert.equal(h.git(api, 'ls-files', '--', name), '');
  assert.equal(shelfRefsOf(api).length, 0);
});

test('只勾選子檔刪除時提示一併取回上層檔案', async (t) => {
  const file = path.join(api, 'parent.txt');
  fs.mkdirSync(file);
  commitFile('parent.txt/nested.txt', 'child\n');
  t.after(async () => {
    await clearShelves();
    fs.rmSync(file, { recursive: true, force: true });
    h.git(api, 'checkout', 'HEAD', '--', 'parent.txt');
  });
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, 'staged\n');
  h.git(api, 'add', '-A', '--', 'parent.txt');
  fs.writeFileSync(file, 'working\n');
  await shelveRows(['nested.txt', 'parent.txt'], 'parent shelf');
  await openUnshelve('parent shelf');
  const box = cv.locator('.unshelve-file [aria-label="parent.txt"]');
  await box.uncheck();
  assert.match(await cv.locator('.unshelve-summary').innerText(), /select.*parent\.txt/i);
  await cv.keyboard.press('Control+Enter');
  assert.ok(await cv.locator('.unshelve-dialog .button.primary').isDisabled());
  await box.check();
  assert.ok(await cv.locator('.unshelve-dialog .button.primary').isEnabled());
});

test('資料夾換成檔案，取回對話框預設勾選上層檔與子檔刪除', async (t) => {
  const folder = 'replacement.txt';
  const file = path.join(api, folder);
  fs.mkdirSync(file);
  commitFile(folder + '/child.txt', 'child\n');
  t.after(async () => {
    await clearShelves();
    fs.rmSync(file, { recursive: true, force: true });
    h.git(api, 'checkout', '--', folder);
  });
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, 'replacement\n');
  await shelveRows(['child.txt', folder], 'replace folder');
  await openUnshelve('replace folder');
  assert.equal(await cv.locator('.unshelve-dialog .unshelve-file input:checked').count(), 2);
  const done = shelfChanged();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await done('全部取回');
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement\n');
  assert.equal(shelfRefsOf(api).length, 0);
});

test('擱置部分段落：輸入框提示只擱置選取的段落；擱置後只剩另一段；取回後兩段都在；使用者暫存的其他檔案留在暫存區', async (t) => {
  t.after(clearShelves);
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  commitFile('hunks.txt', `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(api, 'hunks.txt'), `${['FIRST', ...lines.slice(1, 19), 'LAST'].join('\n')}\n`);
  fs.writeFileSync(path.join(api, 'shelf-staged.txt'), 's\n');
  h.git(api, 'add', '--', 'shelf-staged.txt');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();

  // 只勾第一段
  await fileRow('hunks.txt').click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(cv, 'Select Changes to Commit');
  await h.until(() => app.calls.panels.length > n, '開選取段落分頁');
  const d = await app.lastPanel();
  await d.page.waitForSelector('.hunk');
  assert.equal(await d.page.locator('.hunk').count(), 2);
  await d.page.locator('.hunk input').nth(1).uncheck();
  await d.page.locator('.button.primary').click();
  await h.until(async () => (await h.texts(cv.locator('.commit-partial'))).includes('1/2 changes'), '顯示 1/2');
  await d.page.close();

  const prompts = app.calls.inputPrompts.length;
  const done = shelfChanged();
  app.calls.inputs.push('hunk shelf');
  await fileRow('hunks.txt').click();
  await fileRow('hunks.txt').click({ button: 'right' });
  await h.menu(cv, 'Shelve Changes…');
  await done('擱置');
  assert.match(app.calls.inputPrompts[prompts] ?? '', /Only the selected changes of 1 file/);
  const text = () => fs.readFileSync(path.join(api, 'hunks.txt'), 'utf8');
  assert.doesNotMatch(text(), /FIRST/, '第一段移走');
  assert.match(text(), /LAST/, '第二段留在工作區');
  const [ref] = shelfRefsOf(api);
  assert.equal(h.git(api, 'diff', '--name-only', `${ref}^1`, ref).trim(), 'hunks.txt', '擱置只有這個檔案');
  const shelved = h.git(api, 'diff', `${ref}^1`, ref);
  assert.match(shelved, /\+FIRST/);
  assert.doesNotMatch(shelved, /LAST/);
  assert.match(h.git(api, 'diff', '--cached', '--name-only'), /shelf-staged\.txt/, '暫存的檔案仍在暫存區');

  await openUnshelve('hunk shelf');
  const restored = shelfChanged();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await restored('取回');
  assert.match(text(), /FIRST[^]*LAST/, '取回後兩段都在');
  assert.equal(shelfRefsOf(api).length, 0, '擱置移除');
  h.git(api, 'checkout', '--', 'hunks.txt');
  h.git(api, 'reset', '-q', '--', 'shelf-staged.txt');
  fs.rmSync(path.join(api, 'shelf-staged.txt'));
});

test('內容相同的兩段：只選第一段時，另一段不會一起擱置', async (t) => {
  t.after(clearShelves);
  const block = (v) => ['one', 'two', 'three', v, 'four', 'five', 'six'];
  const text = (a, b) => `${[...block(a), ...Array.from({ length: 10 }, (_, i) => `gap ${i}`), ...block(b)].join('\n')}\n`;
  commitFile('twins.txt', text('value', 'value'));
  fs.writeFileSync(path.join(api, 'twins.txt'), text('changed', 'changed'));
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  await fileRow('twins.txt').click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(cv, 'Select Changes to Commit');
  await h.until(() => app.calls.panels.length > n, '開選取段落分頁');
  const d = await app.lastPanel();
  await d.page.waitForSelector('.hunk');
  await d.page.locator('.hunk input').nth(1).uncheck();
  await d.page.locator('.button.primary').click();
  await h.until(async () => (await h.texts(cv.locator('.commit-partial'))).includes('1/2 changes'), '顯示 1/2');
  await d.page.close();
  await shelveRows(['twins.txt'], 'twin shelf');
  assert.equal(fs.readFileSync(path.join(api, 'twins.txt'), 'utf8'), text('value', 'changed'));
  h.git(api, 'checkout', '--', 'twins.txt');
});

test('選好段落後那一段又被修改：擱置與提交都報錯，不會略過或改成整個檔案', async (t) => {
  t.after(clearShelves);
  const text = (a, b) => `${[a, ...Array.from({ length: 20 }, (_, i) => `mid ${i}`), b].join('\n')}\n`;
  commitFile('stale.txt', text('one', 'two'));
  const file = path.join(api, 'stale.txt');
  fs.writeFileSync(file, text('ONE', 'TWO'));
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  await fileRow('stale.txt').click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(cv, 'Select Changes to Commit');
  await h.until(() => app.calls.panels.length > n, '開選取段落分頁');
  const d = await app.lastPanel();
  await d.page.waitForSelector('.hunk');
  await d.page.locator('.hunk input').nth(1).uncheck();
  await d.page.locator('.button.primary').click();
  await h.until(async () => (await h.texts(cv.locator('.commit-partial'))).includes('1/2 changes'), '顯示 1/2');
  await d.page.close();

  fs.writeFileSync(file, text('ONE AGAIN', 'TWO'));
  const head = h.git(api, 'rev-parse', 'HEAD');
  for (let i = 0; i < 2; i++) {
    const errors = app.calls.errors.length;
    await shelveRows(['stale.txt'], 'stale shelf');
    assert.match(app.calls.errors.slice(errors).join('\n'), /changes selected in stale\.txt have been modified/);
    assert.equal(shelfRefsOf(api).length, 0);
  }
  // 不動 stale.txt 的勾選：重新勾選等於改選整個檔案
  for (const name of ['.gitignore', 'config.ts', 'index.ts', 'staged-by-me.txt']) if ((await fileRow(name).count()) > 0 && (await box(name).isChecked())) await box(name).click();
  const errors = app.calls.errors.length;
  await cv.locator('.commit-message').fill('stale');
  await cv.locator('.commit-message').press('Control+Enter');
  await h.until(() => app.calls.errors.length > errors, '提交報錯');
  assert.match(app.calls.errors.slice(errors).join('\n'), /changes selected in stale\.txt have been modified/);
  assert.equal(h.git(api, 'rev-parse', 'HEAD'), head);
  assert.equal(fs.readFileSync(file, 'utf8'), text('ONE AGAIN', 'TWO'));
  h.git(api, 'checkout', '--', 'stale.txt');
});

test('選取段落按取消：檔案維持沒勾選，不會一起提交；套用後才勾選', async () => {
  commitFile('cancel.txt', 'one\n');
  fs.writeFileSync(path.join(api, 'cancel.txt'), 'two\n');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  if (await box('cancel.txt').isChecked()) await box('cancel.txt').click();
  const open = async () => {
    await fileRow('cancel.txt').click({ button: 'right' });
    const n = app.calls.panels.length;
    await h.menu(cv, 'Select Changes to Commit');
    await h.until(() => app.calls.panels.length > n, '開選取段落分頁');
    const d = await app.lastPanel();
    await d.page.waitForSelector('.hunk');
    return d;
  };
  const cancelled = await open();
  await cancelled.page.locator('.button.secondary', { hasText: 'Cancel' }).click();
  await h.until(() => cancelled.panel.disposed);
  await cancelled.page.close();
  await reload();
  assert.equal(await box('cancel.txt').isChecked(), false);
  const applied = await open();
  await applied.page.locator('.button.primary').click();
  await h.until(() => box('cancel.txt').isChecked(), '套用後勾選');
  await applied.page.close();
  h.git(api, 'checkout', '--', 'cancel.txt');
  await reload();
});

test('選好段落後檔案被刪除：報錯，不會改成提交刪除', async (t) => {
  t.after(clearShelves);
  const text = (a, b) => `${[a, ...Array.from({ length: 20 }, (_, i) => `mid ${i}`), b].join('\n')}\n`;
  commitFile('gone.txt', text('one', 'two'));
  fs.writeFileSync(path.join(api, 'gone.txt'), text('ONE', 'TWO'));
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  await fileRow('gone.txt').click({ button: 'right' });
  const n = app.calls.panels.length;
  await h.menu(cv, 'Select Changes to Commit');
  await h.until(() => app.calls.panels.length > n, '開選取段落分頁');
  const d = await app.lastPanel();
  await d.page.waitForSelector('.hunk');
  await d.page.locator('.hunk input').nth(1).uncheck();
  await d.page.locator('.button.primary').click();
  await h.until(async () => (await h.texts(cv.locator('.commit-partial'))).includes('1/2 changes'), '顯示 1/2');
  await d.page.close();
  fs.rmSync(path.join(api, 'gone.txt'));
  await reload();
  const errors = app.calls.errors.length;
  await shelveRows(['gone.txt'], 'gone shelf');
  assert.match(app.calls.errors.slice(errors).join('\n'), /changes selected in gone\.txt have been modified/);
  assert.equal(shelfRefsOf(api).length, 0);
  h.git(api, 'checkout', '--', 'gone.txt');
  await reload();
});

test('取回到 changelist：預設為擱置名稱；已追蹤的檔案放進該 changelist', async (t) => {
  t.after(clearShelves);
  commitFile('cl.txt', 'one\n');
  fs.writeFileSync(path.join(api, 'cl.txt'), 'two\n');
  await shelveRows(['cl.txt'], 'cl shelf');
  await h.until(() => fs.readFileSync(path.join(api, 'cl.txt'), 'utf8') === 'one\n', '擱置');
  await openUnshelve('cl shelf');
  assert.equal(await cv.locator('.unshelve-changelist').inputValue(), 'cl shelf');
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => fs.readFileSync(path.join(api, 'cl.txt'), 'utf8') === 'two\n', '取回');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await h.until(async () => {
    const list = await rows();
    const idx = list.findIndex((r) => r.startsWith('cl shelf'));
    return idx >= 0 && list.slice(idx + 1).some((r) => r.includes('cl.txt'));
  }, 'changelist 裡有 cl.txt');
  h.git(api, 'checkout', '--', 'cl.txt');
});

test('取回時檔案已存在：標示並預設不勾，只取回其他檔；勾選後才覆蓋', async (t) => {
  t.after(clearShelves);
  fs.writeFileSync(path.join(api, 'exists.txt'), 'shelved\n');
  fs.writeFileSync(path.join(api, 'exists-other.txt'), 'other\n');
  await shelveRows(['exists.txt', 'exists-other.txt'], 'exists shelf');
  await h.until(() => !fs.existsSync(path.join(api, 'exists.txt')), '擱置');
  // 擱置分頁已載入檔案後，工作區才出現同名檔案
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await shelfRowOf('exists shelf').count()) === 1, '清單');
  await shelfRowOf('exists shelf').click();
  await h.until(async () => (await h.texts(cv.locator('.shelf-pane .stash-files .tree-row'))).some((x) => x.includes('exists.txt')), '檔案清單');
  fs.writeFileSync(path.join(api, 'exists.txt'), 'mine\n');

  // 由檔案清單取回：已存在的檔案也要自己勾選才覆蓋
  await cv.locator('.shelf-pane .stash-files .tree-row', { hasText: 'exists.txt' }).first().click({ button: 'right' });
  await h.menu(cv, 'Unshelve…');
  await cv.waitForSelector('.unshelve-dialog');
  assert.equal(await cv.locator('.unshelve-dialog .unshelve-file input:checked').count(), 0);
  await cv.keyboard.press('Escape');

  await shelfRowOf('exists shelf').dblclick();
  await cv.waitForSelector('.unshelve-dialog');
  const row = cv.locator('.unshelve-dialog .unshelve-file', { hasText: 'exists.txt' }).filter({ hasNotText: 'exists-other' });
  assert.match(await row.innerText(), /already exists; check to overwrite/);
  assert.equal(await row.locator('input').isChecked(), false, '已存在的預設不勾');
  const both = shelfChanged(2);
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => fs.existsSync(path.join(api, 'exists-other.txt')), '其他檔取回');
  assert.equal(fs.readFileSync(path.join(api, 'exists.txt'), 'utf8'), 'mine\n', '不勾不覆蓋');
  // 檔案還原後才從擱置移除：立刻再開對話框，也只列出還在擱置中的檔案
  await openUnshelve('exists shelf');
  assert.equal(await cv.locator('.unshelve-dialog .unshelve-file').count(), 1);
  await cv.locator('.unshelve-dialog .unshelve-file input').first().check();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await both('兩次取回');
  assert.equal(fs.readFileSync(path.join(api, 'exists.txt'), 'utf8'), 'shelved\n', '勾選後覆蓋');
  assert.equal(shelfRefsOf(api).length, 0, '擱置移除');
  fs.rmSync(path.join(api, 'exists.txt'));
  fs.rmSync(path.join(api, 'exists-other.txt'));
});

test('取回有衝突：衝突清單自動打開、「他們的」標示擱置名稱；依序取回在這筆停下並提示', async (t) => {
  t.after(clearShelves);
  commitFile('clash.txt', 'base\n');
  fs.writeFileSync(path.join(api, 'clash.txt'), 'shelved\n');
  await shelveRows(['clash.txt'], 'clash shelf');
  await h.until(() => fs.readFileSync(path.join(api, 'clash.txt'), 'utf8') === 'base\n', '擱置');
  fs.writeFileSync(path.join(api, 'after.txt'), 'after\n');
  await shelveRows(['after.txt'], 'after shelf');
  commitFile('clash.txt', 'committed\n');

  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await shelfRowOf('clash shelf').count()) === 1 && (await shelfRowOf('after shelf').count()) === 1, '清單');
  await shelfRowOf('clash shelf').click();
  await shelfRowOf('after shelf').click({ modifiers: ['Control'] });
  await shelfRowOf('after shelf').click({ button: 'right' });
  await h.menu(cv, 'Unshelve 2 Entries…');
  await cv.waitForSelector('.unshelve-dialog');
  assert.match(await cv.locator('.unshelve-dialog .push-header').innerText(), /clash shelf.*\(1\/2\)/);
  const warnings = app.calls.warnings.length;
  await cv.locator('.unshelve-dialog .button.primary').click();
  await h.until(() => h.git(api, 'diff', '--name-only', '--diff-filter=U').includes('clash.txt'), 'clash.txt 衝突');
  await h.until(() => app.calls.panels.some((p) => p.viewType === 'branchloft.conflicts' && !p.disposed), '衝突清單打開');
  assert.match(fs.readFileSync(path.join(api, '.git', 'branchloft-unshelve'), 'utf8'), /Shelf: clash shelf/, '「他們的」標示擱置名稱');
  await h.until(() => app.calls.warnings.slice(warnings).some((w) => /Stopped after "clash shelf"\. 1 shelved entries were not unshelved/.test(w)), '提示停下');
  assert.equal(await cv.locator('.unshelve-dialog').count(), 0, '不再開下一筆');
  await h.until(async () => (await shelfRowOf('clash shelf').count()) === 0 && (await shelfRowOf('after shelf').count()) === 1, '衝突的檔案已從擱置移除；下一筆保留');

  h.git(api, 'checkout', '-q', 'HEAD', '--', 'clash.txt');
});

test('取回時暫存的版本放不回暫存區：提示，檔案留在擱置', async (t) => {
  t.after(clearShelves);
  const file = path.join(api, 'staged-twice.txt');
  commitFile('staged-twice.txt', 'base\n');
  fs.writeFileSync(file, 'staged\n');
  h.git(api, 'add', '--', 'staged-twice.txt');
  fs.writeFileSync(file, 'working\n');
  await shelveRows(['staged-twice.txt'], 'staged shelf');
  fs.writeFileSync(file, 'mine\n');
  h.git(api, 'add', '--', 'staged-twice.txt');
  fs.writeFileSync(file, 'base\n');
  await openUnshelve('staged shelf');
  const warnings = app.calls.warnings.length;
  const done = shelfChanged();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await done('取回');
  assert.match(app.calls.warnings.slice(warnings).join('\n'), /Could not restore the staged version of staged-twice\.txt/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'working\n');
  assert.equal(shelfRefsOf(api).length, 1);
  h.git(api, 'checkout', '-q', 'HEAD', '--', 'staged-twice.txt');
});

test('只有暫存的版本有變更的檔案：可以單獨擱置；放不回去時，使用者現有的變更不移到其他 changelist', async (t) => {
  t.after(clearShelves);
  const file = path.join(api, 'only-staged.txt');
  commitFile('only-staged.txt', 'base\n');
  fs.writeFileSync(file, 'staged\n');
  h.git(api, 'add', '--', 'only-staged.txt');
  fs.writeFileSync(file, 'base\n');
  await shelveRows(['only-staged.txt'], 'only shelf');
  assert.equal(h.git(api, 'status', '--porcelain', '--', 'only-staged.txt'), '');
  fs.writeFileSync(file, 'mine\n');
  h.git(api, 'add', '--', 'only-staged.txt');
  await openUnshelve('only shelf');
  assert.equal(await cv.locator('.unshelve-changelist').inputValue(), 'only shelf');
  const done = shelfChanged();
  await cv.locator('.unshelve-dialog .button.primary').click();
  await done('取回');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
  await reload();
  const list = await rows();
  const at = list.findIndex((r) => r.includes('only-staged.txt'));
  assert.ok(at >= 0);
  const own = list.findIndex((r) => r.startsWith('only shelf'));
  assert.ok(own < 0 || own > at, list.join('\n'));
  assert.equal(shelfRefsOf(api).length, 1);
  h.git(api, 'checkout', '-q', 'HEAD', '--', 'only-staged.txt');
});

test('依序取回期間手動取回另一筆：不換掉目前的對話框，只取回畫面上這一筆', async (t) => {
  t.after(clearShelves);
  for (const n of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(api, `q-${n}.txt`), `${n}\n`);
    await shelveRows([`q-${n}.txt`], `q ${n}`);
  }
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await h.until(async () => (await shelfRowOf('q ').count()) === 3, '清單');
  await shelfRowOf('q one').click();
  await shelfRowOf('q two').click({ modifiers: ['Control'] });
  await shelfRowOf('q two').click({ button: 'right' });
  await h.menu(cv, 'Unshelve 2 Entries…');
  await cv.waitForSelector('.unshelve-dialog');
  const release = cvView.hold('shelfUnshelveNext');
  const warnings = app.calls.warnings.length;
  try {
    await cv.locator('.unshelve-dialog .button.primary').click();
    await h.until(async () => (await shelfRowOf('q ').count()) === 2, '第一筆取回');
    await shelfRowOf('q three').dblclick();
    await cv.waitForSelector('.unshelve-dialog');
    // 手動開的對話框關掉再開：先前的依序取回也不會接回來
    await cv.keyboard.press('Escape');
  } finally {
    release();
  }
  await h.until(() => app.calls.warnings.slice(warnings).some((w) => /1 shelved entries were not unshelved/.test(w)), '提示剩下的沒有取回');
  assert.equal(await cv.locator('.unshelve-dialog').count(), 0, '沒有開 q two');
  await shelfRowOf('q three').dblclick();
  await cv.waitForSelector('.unshelve-dialog');
  const done = shelfChanged();
  await cv.keyboard.press('Control+Enter');
  await done('取回');
  assert.deepEqual(['one', 'two', 'three'].map((n) => fs.existsSync(path.join(api, `q-${n}.txt`))), [true, false, true]);
  assert.equal(shelfRefsOf(api).length, 1);
  for (const n of ['one', 'three']) fs.rmSync(path.join(api, `q-${n}.txt`));
});

test('取回對話框等待檔案清單時：改選另一筆就不再開；這一筆已不存在時接著開下一筆', async (t) => {
  t.after(clearShelves);
  for (const n of ['one', 'two']) {
    fs.writeFileSync(path.join(api, `p-${n}.txt`), `${n}\n`);
    await shelveRows([`p-${n}.txt`], `p ${n}`);
  }
  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  const fileShown = (name) => h.until(async () => (await h.texts(cv.locator('.shelf-pane .stash-files .tree-row'))).some((x) => x.includes(name)), `檔案清單 ${name}`);
  await h.until(async () => (await shelfRowOf('p ').count()) === 2, '清單');
  await shelfRowOf('p two').click();
  await fileShown('p-two.txt');
  const release = cvView.hold('shelfFiles');
  try {
    await shelfRowOf('p one').dblclick();
    await shelfRowOf('p two').click({ button: 'right' });
    await cv.keyboard.press('Escape');
    await shelfRowOf('p one').click();
  } finally {
    release();
  }
  await fileShown('p-one.txt');
  assert.equal(await cv.locator('.unshelve-dialog').count(), 0);

  await shelfRowOf('p two').click({ modifiers: ['Control'] });
  await shelfRowOf('p two').click({ button: 'right' });
  const oldest = h.git(api, 'for-each-ref', '--format=%(refname)', '--sort=refname', '--count=1', 'refs/branchloft/shelf/');
  h.git(api, 'update-ref', '-d', oldest);
  await h.menu(cv, 'Unshelve 2 Entries…');
  await cv.waitForSelector('.unshelve-dialog');
  assert.match(await cv.locator('.unshelve-dialog .push-header').innerText(), /p two.*\(2\/2\)/);
});

test('匯入 patch：檔名對不上時依能否套用判斷 repo；都套不上時請使用者選，選了仍套不上就顯示錯誤、不匯入', async (t) => {
  t.after(clearShelves);
  const out = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'branchloft-import-'));
  fs.appendFileSync(path.join(web, 'src/App.css'), '/* import */\n');
  const good = path.join(out, 'whatever.patch');
  fs.writeFileSync(good, `${h.git(web, 'diff', '--', 'src/App.css')}\n`);
  h.git(web, 'checkout', '--', 'src/App.css');
  const bad = path.join(out, 'nowhere.patch');
  fs.writeFileSync(bad, ['diff --git a/missing.txt b/missing.txt', '--- a/missing.txt', '+++ b/missing.txt', '@@ -1 +1 @@', '-nope', '+yes', ''].join('\n'));

  await cv.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  const picks = app.calls.quickPicks.length;
  app.calls.dialogs.push([good]);
  app.calls.inputs.push('auto repo');
  await cv.locator('.shelf-pane [title="Import Patches…"]').click();
  await h.until(() => shelfRefsOf(web).length === 1, '匯入到 web-app');
  assert.equal(app.calls.quickPicks.length, picks, '能判斷時不問');
  assert.equal(shelfRefsOf(api).length, 0);

  const errors = app.calls.errors.length;
  app.calls.dialogs.push([bad]);
  app.calls.picks.push((x) => x.label === 'api-server');
  app.calls.inputs.push('bad import');
  await cv.locator('.shelf-pane [title="Import Patches…"]').click();
  await h.until(() => app.calls.errors.length > errors, '顯示錯誤');
  assert.ok(app.calls.quickPicks.length > picks, '請使用者選 repo');
  assert.match(app.calls.errors.slice(errors).join('\n'), /Could not import into api-server/);
  assert.equal(shelfRefsOf(api).length, 0, '沒有匯入');
  await cv.locator('.commit-tab', { hasText: /^Commit$/ }).click();
});

/** 送一次更新給提交視窗，並等頁面收到 */
async function updateWhilePressed() {
  const n = cvView.posted.commitState ?? 0;
  app.fireWatchers();
  await h.until(() => (cvView.posted.commitState ?? 0) > n, 30000);
  await cv.evaluate(() => new Promise((r) => setTimeout(r)));
}

test('滑鼠按住時收到更新：點擊與雙擊仍有效，放開後才更新清單', async (t) => {
  const added = path.join(web, 'while-pressed.txt');
  t.after(async () => {
    await cv.mouse.up();
    fs.rmSync(added, { force: true });
    await reload();
  });
  await cv.locator('.commit-tree').evaluate((tree) => {
    tree.clicks = [];
    for (const type of ['click', 'dblclick']) tree.addEventListener(type, (e) => tree.clicks.push(`${type} ${e.target.closest('.tree-row')?.dataset.key}`));
  });
  const clicks = () => cv.locator('.commit-tree').evaluate((tree) => tree.clicks.splice(0));
  const target = cv.locator('.commit-tree .tree-row:has(.commit-section)').first();
  const key = await target.getAttribute('data-key');
  const expanded = () => target.getAttribute('aria-expanded');
  const before = await expanded();
  const pos = await target.locator('.tree-label').boundingBox();
  await cv.mouse.move(pos.x + pos.width / 2, pos.y + pos.height / 2);
  for (const clickCount of [1, 2]) {
    await cv.mouse.down({ clickCount });
    await updateWhilePressed();
    await cv.mouse.up({ clickCount });
  }
  assert.deepEqual(await clicks(), [`click ${key}`, `click ${key}`, `dblclick ${key}`]);
  assert.notEqual(await expanded(), before);
  await target.locator('.tree-label').dblclick();
  assert.equal(await expanded(), before);

  const shown = () => cv.locator('.commit-tree .tree-row', { hasText: 'while-pressed.txt' }).count();
  await cv.mouse.down();
  fs.writeFileSync(added, 'x');
  await updateWhilePressed();
  assert.equal(await shown(), 0);
  await cv.mouse.up();
  await h.until(async () => (await shown()) === 1);
});

test('按住後沒有收到放開：焦點離開就恢復更新；處理更新時出錯不影響後面的更新', async (t) => {
  const added = path.join(web, 'after-blur.txt');
  t.after(async () => {
    await cv.mouse.up();
    fs.rmSync(added, { force: true });
    await reload();
  });
  const pos = await cv.locator('.commit-tree .tree-row .tree-label').first().boundingBox();
  await cv.mouse.move(pos.x + 2, pos.y + 2);
  await cv.mouse.down();
  await cv.evaluate(() => window.postMessage({ type: 'commitState', state: {} }, '*'));
  fs.writeFileSync(added, 'x');
  await updateWhilePressed();
  const failed = cv.waitForEvent('pageerror');
  await cv.evaluate(() => window.dispatchEvent(new Event('blur')));
  const { message } = await failed;
  // 這個錯誤是測試製造的，不算進最後的 webview 錯誤檢查
  cvView.log.splice(cvView.log.indexOf(`[pageerror] ${message}`), 1);
  await h.until(async () => (await cv.locator('.commit-tree .tree-row', { hasText: 'after-blur.txt' }).count()) === 1);
});

test('鍵盤：空白鍵切換勾選；提交訊息中 Ctrl+Enter 提交', async () => {
  await cv.locator('.commit-tab', { hasText: 'Commit' }).click();
  fs.appendFileSync(path.join(web, 'src/App.css'), '/* keyboard */\n');
  await reload();
  await fileRow('App.css').click();
  const before = await box('App.css').isChecked();
  await cv.keyboard.press(' ');
  await h.until(async () => (await box('App.css').isChecked()) !== before);
  if (!(await box('App.css').isChecked())) await cv.keyboard.press(' ');
  for (let i = 0; i < 20; i++) {
    const others = cv.locator('.commit-tree .tree-row').filter({ hasNot: cv.locator('text=App.css') }).locator('input.commit-check:checked');
    if ((await others.count()) === 0) break;
    const row = await others.first().evaluate((el) => el.closest('.tree-row')?.textContent ?? '');
    if (/App\.css|web-app|src|Changes/.test(row)) break;
    await others.first().click();
  }
  await cv.locator('.commit-message').fill('style: keyboard commit');
  await cv.locator('.commit-message').press('Control+Enter');
  await h.until(() => h.git(web, 'log', '-1', '--format=%s') === 'style: keyboard commit');
});

test('沒有 webview 錯誤（Log、提交視窗、對話框分頁）', () => {
  assert.deepEqual(app.pageErrors(), []);
});
