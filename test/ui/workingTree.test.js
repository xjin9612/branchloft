'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const h = require('./host');

let app, cv, provider, api, web;
before(async () => {
  const pg = h.makePlayground();
  app = await h.launch(pg);
  cv = await app.commitView();
  provider = app.calls.providers['branchloft.commit'];
  const repos = await app.api.repositories();
  api = repos.find((r) => r.name === 'api-server').root;
  web = repos.find((r) => r.name === 'web-app').root;
});
after(async () => app && app.close());

test('diff 切換失敗保留原位置及清單', async () => {
  const nav = provider.provider.diffs;
  const entry = (path) => ({ root: api, path, target: () => ({ title: path, left: path, right: path }) });
  await nav.open(['a', 'b', 'c'].map(entry), 0);
  app.calls.failCommands.push('vscode.diff');
  try {
    await assert.rejects(nav.step(1));
  } finally {
    app.calls.failCommands.pop();
  }
  const count = app.calls.executed.length;
  await nav.open([{ ...entry('x'), target: () => undefined }], 0);
  await nav.step(1);
  assert.equal(app.calls.executed.slice(count).filter(([c]) => c === 'vscode.diff').at(-1)?.[3], 'b · 2/3');
});

test('單一 repo 讀取失敗時其他 repo 繼續更新，同一錯誤恢復後才再通知', async () => {
  const repo = provider.provider.getRepository(api);
  const get = repo.getWorkingChanges;
  const file = web + '/unaffected.txt';
  const errors = () => app.calls.errors.filter((s) => s.includes('index unreadable')).length;
  const key = api + '\0src/config.ts';
  const store = provider.store;
  const fail = async () => { throw new Error('index unreadable'); };
  const box = cv.page.locator('.commit-tree .tree-row', { hasText: 'config.ts' }).locator('.commit-check');
  await provider.refresh();
  await box.uncheck();
  try {
    provider.partial.set(key, new Set(['test']));
    await provider.saveStore({ ...store, assign: { ...store.assign, [key]: store.active } });
    repo.getWorkingChanges = fail;
    fs.writeFileSync(file, 'fresh');
    for (let i = 0; i < 4; i++) await provider.refresh();
    const changes = (root) => provider.lastState.repos.find((r) => r.root === root)?.changes ?? [];
    assert.ok(changes(web).some((c) => c.path === 'unaffected.txt'));
    assert.ok(changes(api).some((c) => c.path === 'src/config.ts'));
    assert.equal(errors(), 1);
    assert.ok(provider.partial.has(key));
    assert.equal(provider.store.assign[key], store.active);
    await cv.page.getByText('unaffected.txt', { exact: true }).waitFor({ timeout: 3000 });
    assert.equal(await box.isChecked(), false);
    repo.getWorkingChanges = get;
    await provider.refresh();
    provider.lastState = undefined;
    repo.getWorkingChanges = fail;
    await provider.refresh();
    assert.equal(errors(), 2);
    assert.ok(changes(web).some((c) => c.path === 'unaffected.txt'));
    assert.equal(provider.store.assign[key], store.active);
  } finally {
    repo.getWorkingChanges = get;
    provider.partial.delete(key);
    await provider.saveStore(store);
    fs.rmSync(file, { force: true });
    await provider.refresh();
    await box.check();
  }
});

test('讀取失敗和 Rollback 失敗時保留逐段選取', async () => {
  const repo = provider.provider.getRepository(api);
  const key = api + '\0src/config.ts';
  const get = repo.getWorkingChanges;
  const rollback = repo.rollback;
  provider.partial.set(key, new Set(['test']));
  try {
    repo.getWorkingChanges = async () => { throw new Error('status failed'); };
    await provider.refresh();
    assert.ok(provider.partial.has(key));
    repo.getWorkingChanges = get;
    repo.rollback = async () => { throw new Error('rollback failed'); };
    const change = (await repo.getWorkingChanges()).find((c) => c.path === 'src/config.ts');
    const done = provider.rollback([{ root: api, change }]);
    await cv.page.locator('.confirm-dialog .button.danger').click({ timeout: 3000 });
    await done;
    assert.ok(provider.partial.has(key));
  } finally {
    provider.partial.delete(key);
    repo.getWorkingChanges = get;
    repo.rollback = rollback;
    await provider.refresh();
  }
});

test('提交視窗勾選刪除不提交同名未追蹤檔案', async () => {
  h.git(api, 'rm', '--cached', 'src/config.ts');
  fs.writeFileSync(api + '/src/config.ts', 'replacement');
  await provider.refresh();
  const rows = cv.page.locator('.commit-tree .tree-row', { hasText: 'config.ts' });
  await h.until(async () => (await rows.count()) === 2);
  const checks = rows.locator('.commit-check');
  await checks.first().uncheck();
  await checks.first().check();
  assert.equal(await checks.last().isChecked(), false);
  const request = (cv.posted.commitDone ?? 0) + 1;
  await cv.page.locator('.commit-message').fill('delete only');
  await cv.page.locator('.commit-actions .primary').click();
  await h.until(() => cv.posted.commitDone === request);
  assert.match(h.git(api, 'show', '--name-status', '--format=', 'HEAD'), /D\s+src\/config.ts/);
  assert.equal(fs.readFileSync(api + '/src/config.ts', 'utf8'), 'replacement');
});

test('Amend 切換 repo 後忽略延遲回來的訊息', async () => {
  fs.appendFileSync(web + '/src/pages/Login.tsx', '\n// amend\n');
  await provider.refresh();
  const page = cv.page;
  const msg = page.locator('.commit-message');
  await msg.fill('');
  const checked = page.locator('.commit-tree .commit-check:checked');
  while (await checked.count()) await checked.first().click();
  const box = (name) => page.locator('.commit-tree .tree-row', { hasText: name }).locator('.commit-check');
  const first = box('config.ts').last();
  await first.check({ timeout: 4000 });
  const n = cv.posted.commitLastMessage ?? 0;
  let held = false;
  const release = cv.hold('commitLastMessage', (m) => {
    if ((m.targets?.[0].root ?? m.root) !== api) return false;
    held = true;
    return true;
  });
  const amend = page.locator('#commit-amend');
  try {
    await amend.check();
    await h.until(() => held);
    await first.uncheck();
    await box('Login.tsx').check({ timeout: 4000 });
    release();
    await h.until(async () => cv.posted.commitLastMessage > n && !!(await msg.inputValue()));
    assert.equal(await msg.inputValue(), h.git(web, 'log', '-1', '--format=%B'));
  } finally {
    release();
    await amend.uncheck();
  }
});

test('只改訊息的 Amend 保持原先選取的 repo，完成後保留下一則草稿', async () => {
  fs.appendFileSync(web + '/src/pages/Login.tsx', '\n// edit\n');
  await provider.refresh();
  const page = cv.page;
  const msg = page.locator('.commit-message');
  await msg.fill('');
  const checked = page.locator('.commit-tree .commit-check:checked');
  while (await checked.count()) await checked.first().click();
  const login = page.locator('.commit-tree .tree-row', { hasText: 'Login.tsx' }).locator('.commit-check');
  await login.check();
  await page.locator('#commit-amend').check();
  await h.until(async () => !!(await msg.inputValue()));
  await login.uncheck();
  const old = h.git(api, 'rev-parse', 'HEAD');
  const release = cv.hold('commitDone');
  const n = cv.posted.commitDone ?? 0;
  try {
    await msg.fill('amended in web');
    await page.locator('.commit-actions .primary').click();
    await msg.fill('next draft');
  } finally {
    release();
  }
  await h.until(() => cv.posted.commitDone > n);
  assert.equal(h.git(api, 'rev-parse', 'HEAD'), old);
  assert.equal(h.git(web, 'log', '-1', '--format=%s'), 'amended in web');
  assert.equal(await msg.inputValue(), 'next draft');
});

for (const [action, button] of [['Commit', 'primary'], ['Commit and Push', 'secondary']]) {
  test(action + ' 成功不清除等待期間另寫的訊息', async () => {
    const msg = cv.page.locator('.commit-message');
    fs.appendFileSync(web + '/src/pages/Login.tsx', 'another change');
    await provider.refresh();
    await cv.page.locator('.commit-tree .tree-row', { hasText: 'Login.tsx' }).locator('.commit-check').check();
    await msg.fill('before');
    const n = cv.posted.commitDone ?? 0;
    const release = cv.hold('commitDone');
    try {
      await cv.page.locator('.commit-actions .' + button).click({ timeout: 3000 });
      await msg.fill('next');
    } finally {
      release();
    }
    await h.until(() => cv.posted.commitDone > n);
    assert.equal(await msg.inputValue(), 'next');
  });
}

test('切換儲藏清除舊檔案，失敗可重試', async () => {
  fs.writeFileSync(web + '/stash-test', 'stash');
  h.git(web, 'stash', 'push', '-u', '-m', 'another');
  await app.run('branchloft.unstash', app.vscode.Uri.file(web + '/src'));
  const d = await app.lastPanel();
  const files = d.page.locator('.push-files');
  const repo = provider.provider.getRepository(web);
  const original = repo.getStashFiles;
  let reject;
  try {
    await h.until(async () => (await files.innerText()).includes('stash-test'));
    repo.getStashFiles = () => new Promise((_, fail) => { reject = fail; });
    const row = d.page.locator('.push-commit', { hasText: 'draft: new page' });
    await row.click({ timeout: 5000 });
    await h.until(() => reject);
    assert.doesNotMatch(await files.innerText(), /stash-test/);
    reject(new Error('read failed'));
    await h.until(async () => (await files.innerText()).includes('read failed'));
    repo.getStashFiles = original;
    await row.click();
    await h.until(async () => (await files.innerText()).includes('App.css'));
  } finally {
    repo.getStashFiles = original;
    reject?.(new Error('read failed'));
  }
});

test('衝突清單採用整檔前核對工作區版本', async () => {
  const resolver = provider.provider.dialogs.conflicts;
  h.git(web, 'switch', '-q', 'main');
  assert.throws(() => h.git(web, 'merge', 'conflict/theme'));
  try {
    const row = (await resolver.data()).find((r) => r.root === web).files.find((f) => f.path === 'src/theme.ts');
    fs.writeFileSync(web + '/' + row.path, 'manual edit');
    await resolver.act([{ ...row, root: web }], 'theirs');
    assert.equal(fs.readFileSync(web + '/' + row.path, 'utf8'), 'manual edit');
  } finally {
    h.git(web, 'merge', '--abort');
  }
});

test('取回對話框停用子模組，預選和全選只勾一般檔', async () => {
  const git = (...args) => h.git(api, ...args);
  const target = git('rev-parse', 'HEAD');
  git('update-index', '--add', '--cacheinfo', '160000', target, 'staged-sub');
  const index = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'index');
  git('update-index', '--add', '--cacheinfo', '160000', target, 'sub');
  fs.writeFileSync(api + '/ordinary', 'new');
  git('add', 'ordinary');
  const hash = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-p', index, '-m', 'shelf:manual manual');
  git('update-ref', 'refs/branchloft/shelf/manual', hash);
  git('restore', '--staged', 'staged-sub', 'sub', 'ordinary');
  fs.unlinkSync(api + '/ordinary');
  await cv.page.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await cv.page.locator('.shelf-list .tree-row', { hasText: 'manual' }).dblclick({ timeout: 6000 });
  const dialog = cv.page.locator('.unshelve-dialog');
  const sub = dialog.locator('input[aria-label="sub"]');
  await sub.waitFor({ timeout: 5000 });
  const staged = dialog.locator('input[aria-label="staged-sub"]');
  assert.ok(await staged.isDisabled());
  assert.equal(await staged.isChecked(), false);
  assert.ok(await sub.isDisabled());
  assert.match(await dialog.innerText(), /submodule/i);
  await dialog.locator('.unshelve-repo input').uncheck();
  await dialog.locator('.unshelve-repo input').check();
  assert.equal(await sub.isChecked(), false);
  assert.equal(await staged.isChecked(), false);
  assert.ok(await dialog.locator('input[aria-label="ordinary"]').isChecked());
  await dialog.locator('.dialog-cancel').click();
  git('update-ref', '-d', 'refs/branchloft/shelf/manual');
  await cv.page.locator('.commit-tab', { hasText: /^Commit$/ }).click();
});

test('舊擱置只預選已追蹤的刪除，不預先同意覆寫同名新檔', async () => {
  const git = (...args) => h.git(web, ...args);
  git('rm', '-q', '--cached', 'src/theme.ts');
  fs.writeFileSync(web + '/src/theme.ts', 'new file');
  git('stash', 'push', '-u', '-m', 'shelf:dup duplicate');
  const hash = git('commit-tree', 'stash^2^{tree}', '-p', 'stash^1', '-p', 'stash^2', '-p', 'stash^3', '-m', 'shelf:dup duplicate');
  git('update-ref', 'refs/branchloft/shelf/dup', hash);
  await cv.page.locator('.commit-tab', { hasText: /^Shelf$/ }).click();
  await cv.page.locator('.shelf-list .tree-row', { hasText: 'duplicate' }).dblclick({ timeout: 6000 });
  const boxes = cv.page.locator('.unshelve-dialog .unshelve-file input[aria-label="src/theme.ts"]');
  await h.until(async () => (await boxes.count()) === 2);
  assert.deepEqual(await boxes.evaluateAll((els) => els.map((e) => e.checked)), [true, false]);
});
