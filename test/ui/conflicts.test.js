// 合併衝突處理：Log 操作列、提交視窗的衝突群組與右鍵選單、衝突清單分頁、三方合併分頁（整段、逐行、手動編輯、復原）
// （對應 docs/TESTING.md「合併衝突」）
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const h = require('./host');

let pg;
let app;
let page;
let cv;
let cvView;
let web;

const read = (p) => fs.readFileSync(path.join(web, p), 'utf8');
/** 目前的衝突檔案（git status 的 u 記錄） */
const conflicted = () =>
  h
    .git(web, 'status', '--porcelain=v2')
    .split('\n')
    .filter((l) => l.startsWith('u '))
    .map((l) => l.split(' ').pop());

before(async () => {
  pg = h.makePlayground();
  web = `${pg}/web-app`;
  // 先收起 web-app 未提交的修改，衝突的處理才不會和它混在一起
  h.git(web, 'stash', '-q');
  app = await h.launch(pg);
  page = app.page;
  cvView = await app.commitView();
  cv = cvView.page;
});
after(async () => app && (await app.close()));

/** 讓 Log 與提交視窗讀取最新狀態 */
async function refresh() {
  const n = cvView.posted.commitState ?? 0;
  app.fireWatchers();
  await cv.locator('.commit-pane:not(.stash-pane) .commit-toolbar [title="Refresh"]').click();
  await h.until(() => (cvView.posted.commitState ?? 0) > n, 30000);
}

/** 開新分頁前先關掉舊的，lastPanel 才會拿到這次開的 */
async function nextPanel(open) {
  const n = app.calls.panels.length;
  await open();
  await h.until(() => app.calls.panels.length > n, 30000);
  return app.lastPanel();
}

const conflictRow = (name) => cv.locator('.commit-tree .tree-row', { hasText: name }).first();

test('合併後有衝突：Log 操作列顯示衝突數與「解決衝突…」；提交視窗列出衝突種類', async () => {
  assert.throws(() => h.git(web, 'merge', 'conflict/theme'));
  assert.deepEqual(conflicted().sort(), ['src/legacy.ts', 'src/theme.ts']);
  await refresh();
  await app.waitOps(true);
  await h.eventually(async () => {
    const bar = await page.locator('.log-ops').innerText();
    assert.match(bar, /web-app: Merge in progress · 2 conflicts/);
    assert.match(bar, /Resolve conflicts…/);
  });
  await h.eventually(async () => {
    const rows = await h.texts(cv.locator('.commit-tree .tree-row'));
    assert.ok(rows.some((r) => /^Merge Conflicts.*Resolve…/.test(r)), rows.join(' / '));
    assert.ok(rows.some((r) => /theme\.ts.*both modified/.test(r)), rows.join(' / '));
    assert.ok(rows.some((r) => /legacy\.ts.*deleted by them/.test(r)), rows.join(' / '));
  });
});

let list;

test('衝突清單分頁：我的／他們的狀態；一邊刪除的檔案採用我的', async () => {
  list = await nextPanel(() => cv.locator('.commit-resolve').click());
  await h.eventually(async () => {
    const rows = await h.texts(list.page.locator('.conflicts-row'));
    assert.equal(rows.length, 2, rows.join(' / '));
    assert.ok(rows.some((r) => /legacy\.ts.*Modified.*Deleted/.test(r)), rows.join(' / '));
    assert.ok(rows.some((r) => /theme\.ts.*Modified.*Modified/.test(r)), rows.join(' / '));
  });
  await list.page.locator('.conflicts-row', { hasText: 'legacy.ts' }).click();
  // 一邊刪除的衝突不能逐行合併
  assert.equal(await list.page.locator('.conflicts-actions .button.primary').isDisabled(), true);
  await list.page.locator('.conflicts-actions .button', { hasText: 'Accept Yours' }).click();
  await h.until(() => !conflicted().includes('src/legacy.ts'));
  assert.equal(read('src/legacy.ts'), 'export const legacy = false;\n');
  await h.eventually(async () => assert.equal(await list.page.locator('.conflicts-row').count(), 1));
});

let merge;

test('三方合併：整段與不衝突的變更、統計', async () => {
  merge = await nextPanel(() => list.page.locator('.conflicts-row', { hasText: 'theme.ts' }).dblclick());
  const p = merge.page;
  await p.waitForSelector('.merge-grid .merge-input');
  assert.match(await p.locator('.merge-heads').innerText(), /Yours\s*main[\s\S]*Result[\s\S]*Theirs\s*conflict\/theme/);
  assert.equal(await p.locator('.merge-counter').innerText(), '1 conflict left · 2 non-conflicting changes');
  // VS Code 主題一定會提供這些變數：衝突用紅色那個，不衝突的變更用藍色那個
  const colors = await p.evaluate(() => {
    const root = document.documentElement.style;
    const vars = { 'diffEditor-removedLineBackground': 'rgb(255, 0, 0)', 'diffEditor-insertedLineBackground': 'rgb(0, 255, 0)', 'merge-incomingContentBackground': 'rgb(0, 0, 255)' };
    for (const [k, v] of Object.entries(vars)) root.setProperty(`--vscode-${k}`, v);
    const color = (sel) => getComputedStyle(document.querySelector(sel)).backgroundColor;
    const found = [color('.merge-cell.result.conflict'), color('.merge-cell.result.change')];
    for (const k of Object.keys(vars)) root.removeProperty(`--vscode-${k}`);
    return found;
  });
  assert.deepEqual(colors, ['rgb(255, 0, 0)', 'rgb(0, 0, 255)']);
  // 結果欄一開始是共同祖先的內容
  const result = () => p.evaluate(() => [...document.querySelectorAll('.merge-input')].map((a) => a.value).join('\n'));
  assert.match(await result(), /theme = "light"[\s\S]*fontSize = 14[\s\S]*radius = 4/);
  await p.locator('button', { hasText: 'Apply Non-Conflicting Changes' }).click();
  assert.match(await result(), /fontSize = 13[\s\S]*radius = 6/);
  assert.equal(await p.locator('.merge-counter').innerText(), '1 conflict left');
  // 整段：左右都按 ≫ → 兩段都放進結果，左邊在前
  await p.locator('.merge-gutter.ours .merge-btn.apply').click();
  await p.locator('.merge-gutter.theirs .merge-btn.apply').click();
  assert.match(await result(), /theme = "system";\nexport const contrast = "auto";\nexport const theme = "dark";\nexport const accent = "#0af";/);
  assert.equal(await p.locator('.merge-counter').innerText(), 'All conflicts resolved');
});

test('三方合併：復原與重做（按鈕、Ctrl+Z）；手動打字後按 ≫ 會蓋掉', async () => {
  const p = merge.page;
  await p.keyboard.press('Control+z');
  await p.keyboard.press('Control+z');
  assert.equal(await p.locator('.merge-counter').innerText(), '1 conflict left');
  await p.keyboard.press('Control+Shift+z');
  assert.equal(await p.locator('.merge-gutter.theirs .merge-btn.apply').count(), 1, '重做一步：只剩右邊的按鈕');
  await p.locator('[title^="Undo"]').click();
  assert.equal(await p.locator('.merge-gutter.ours .merge-btn.apply').count(), 1);
  // 還沒決定的衝突區塊手動打字後，按 ≫ 會以套用的結果蓋掉
  const input = p.locator('.merge-cell.result.conflict .merge-input');
  await input.click();
  await p.keyboard.type('typed ');
  assert.match(await p.locator('.merge-cell.result .merge-input').nth(1).inputValue(), /typed /);
  await p.locator('.merge-gutter.ours .merge-btn.apply').click();
  assert.equal(await p.locator('.merge-cell.result .merge-input').nth(1).inputValue(), 'export const theme = "system";\nexport const contrast = "auto";');
  await p.keyboard.press('Control+z');
  await p.keyboard.press('Control+z');
  assert.equal(await p.locator('.merge-cell.result .merge-input').nth(1).inputValue(), 'export const theme = "light";\nexport const contrast = "normal";');
});

test('三方合併：逐行模式各行自己的 ≫ ✕；結果欄可直接打字並復原', async () => {
  const p = merge.page;
  await p.locator('.merge-line-toggle').click();
  assert.equal(await p.locator('.merge-line-toggle').getAttribute('aria-pressed'), 'true');
  // 衝突區塊兩邊各兩行 → 各兩組按鈕
  assert.equal(await p.locator('.merge-gutter.ours .merge-btn.apply').count(), 2);
  assert.equal(await p.locator('.merge-gutter.theirs .merge-btn.apply').count(), 2);
  // 左邊第 1 行 ≫、右邊第 2 行 ≪，其餘 ✕
  await p.locator('.merge-gutter.ours .merge-gutter-line').nth(0).locator('.apply').click();
  await p.locator('.merge-gutter.ours .merge-gutter-line').nth(1).locator('.ignore').click();
  await p.locator('.merge-gutter.theirs .merge-gutter-line').nth(0).locator('.ignore').click();
  await p.locator('.merge-gutter.theirs .merge-gutter-line').nth(1).locator('.apply').click();
  const conflictInput = p.locator('.merge-cell.result.resolved .merge-input').first();
  assert.equal(await conflictInput.inputValue(), 'export const theme = "system";\nexport const accent = "#0af";');
  assert.equal(await p.locator('.merge-counter').innerText(), 'All conflicts resolved');
  // 手動編輯
  await conflictInput.click();
  await p.keyboard.press('End');
  await p.keyboard.type(' // edited');
  assert.match(await conflictInput.inputValue(), /accent = "#0af"; \/\/ edited$/);
  await p.keyboard.press('Control+z');
  assert.doesNotMatch(await p.locator('.merge-cell.result .merge-input').nth(1).inputValue(), /edited/);
  await p.keyboard.press('Control+Shift+z');
  assert.match(await p.evaluate(() => [...document.querySelectorAll('.merge-input')].map((a) => a.value).join('\n')), /edited/);
});

test('套用：寫入結果並標記已解決；衝突清單出現「繼續合併」，按下完成合併', async () => {
  const p = merge.page;
  await p.locator('.push-footer .button.primary', { hasText: 'Apply' }).click();
  await h.until(() => conflicted().length === 0);
  assert.equal(
    read('src/theme.ts'),
    '// theme settings\nexport const theme = "system";\nexport const accent = "#0af"; // edited\n\nexport const fontSize = 13;\nexport const lineHeight = 1.5;\nexport const radius = 6;\n',
  );
  await h.until(() => merge.panel.disposed);
  await h.eventually(async () => assert.equal(await list.page.locator('.conflicts-continue').innerText(), 'Continue Merge'));
  await list.page.locator('.conflicts-continue').click();
  await h.until(() => h.git(web, 'log', '-1', '--format=%P').split(' ').length === 2, 30000);
  await app.waitOps(false);
  list.panel.dispose();
  await list.page.close();
});

test('cherry-pick 衝突：提交視窗右鍵「標記為已解決」（仍有衝突標記時要確認）、「採用他們的」刪除檔案', async () => {
  h.git(web, 'reset', '-q', '--hard', 'HEAD~1');
  assert.throws(() => h.git(web, 'cherry-pick', 'conflict/theme'));
  await refresh();
  await h.eventually(async () => assert.ok(await conflictRow('theme.ts').count()));
  await conflictRow('theme.ts').click({ button: 'right' });
  const items = await h.texts(cv.locator('.context-menu .menu-item'));
  for (const s of ['Merge…', 'Resolve Conflicts…', 'Accept Yours', 'Accept Theirs', 'Mark as Resolved']) assert.ok(items.some((x) => x.startsWith(s)), `${s}：${items.join(' / ')}`);
  await h.menu(cv, 'Mark as Resolved');
  await cv.waitForSelector('.confirm-dialog');
  assert.match(await cv.locator('.confirm-dialog').innerText(), /conflict markers/);
  await cv.locator('.confirm-dialog .button.secondary').click();
  await cv.waitForTimeout(300);
  assert.ok(conflicted().includes('src/theme.ts'), '取消後仍是衝突');
  await conflictRow('legacy.ts').click({ button: 'right' });
  await h.menu(cv, 'Accept Theirs');
  await h.until(() => !conflicted().includes('src/legacy.ts'));
  assert.equal(fs.existsSync(path.join(web, 'src/legacy.ts')), false, '他們刪除了這個檔案');
  // 用他們的版本解決 theme.ts，再從 Log 操作列繼續
  await refresh();
  await conflictRow('theme.ts').click({ button: 'right' });
  await h.menu(cv, 'Accept Theirs');
  await h.until(() => conflicted().length === 0);
  assert.match(read('src/theme.ts'), /theme = "dark"/);
  await app.waitOps(true);
  await page.locator('.log-ops .link', { hasText: 'Continue' }).click();
  await h.until(() => h.git(web, 'log', '-1', '--format=%s') === 'feat(ui): default to dark theme', 30000);
});

/** 測試與擴充套件共用事件迴圈，等待時須讓擴充套件有機會解鎖。 */
async function updateIndex(args, input) {
  const end = Date.now() + 10000;
  for (;;) {
    try {
      execFileSync('git', ['update-index', ...args], {
        cwd: web, input, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
      });
      return;
    } catch (e) {
      if (!/index\.lock'?: File exists/i.test(e.stderr) || Date.now() >= end) throw e;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

function indexConflict(p, mode, contents) {
  const git = (args, input) => execFileSync('git', args, { cwd: web, encoding: 'utf8', input }).trim();
  const entries = contents.flatMap((s, i) => s ? [mode + ' ' + git(['hash-object', '-w', '--stdin'], s) + ' ' + (i + 1) + '\t' + p + '\n'] : []);
  return updateIndex(['--index-info'], entries.join(''));
}

test('建立測試衝突時等待其他程序釋放索引', async () => {
  const lock = path.join(web, '.git', 'index.lock');
  fs.writeFileSync(lock, 'busy', { flag: 'wx' });
  const released = new Promise((resolve) => setTimeout(() => {
    fs.unlinkSync(lock);
    resolve();
  }, 80));
  try {
    await indexConflict('lock-test.txt', '100644', ['base', 'mine', 'other']);
    assert.ok(conflicted().includes('lock-test.txt'));
  } finally {
    await released;
    await updateIndex(['--force-remove', '--', 'lock-test.txt']);
  }
});

let nextFile = 0;
async function editMiddle(t, base, { between = false, eol = '\r\n', final = false } = {}) {
  const name = `manual-${++nextFile}.txt`;
  const content = (side, middle) => [between ? side + '1' : 'before', ...middle, between ? side + '2' : 'after'].join(eol) + (final ? eol : '');
  const versions = ['base', 'mine', 'other'].map((side) => content(side, between || side === 'base' ? base : [side]));
  fs.writeFileSync(path.join(web, name), versions[1]);
  t.after(async () => {
    try {
      await updateIndex(['--force-remove', '--', name]);
    } finally {
      fs.rmSync(path.join(web, name), { force: true });
    }
  });
  await indexConflict(name, '100644', versions);
  await refresh();
  const dialog = await nextPanel(() => conflictRow(name).dblclick());
  const p = dialog.page;
  t.after(async () => {
    dialog.panel.dispose();
    await p.close();
  });
  const areas = p.locator('.merge-input');
  const area = areas.nth(1);
  const numbers = p.locator('.merge-cell.result').nth(1).locator('.merge-nums > div');
  if (between) {
    await areas.first().fill('mine1');
    await areas.last().fill('mine2');
  }
  const check = async (lines) => {
    assert.equal(await area.inputValue(), lines.join('\n'));
    assert.equal(await numbers.count(), lines.length);
    assert.equal(await area.evaluate((a) => a.classList.contains('empty')), lines.length === 0);
    assert.deepEqual(await p.locator('.merge-nums > div').allTextContents(), Array.from({ length: lines.length + 2 }, (_, i) => String(i + 1)));
  };
  const apply = async (lines) => {
    await check(lines);
    await p.locator('.push-footer .button.primary').click();
    await h.until(() => dialog.panel.disposed && !conflicted().includes(name));
    assert.equal(read(name), content('mine', lines));
  };
  await area.focus();
  return { p, area, numbers, check, apply };
}

for (const eol of ['\n', '\r\n']) for (const final of [false, true]) for (const blank of [false, true]) {
  test('手動清空合併區段與保留空行 ' + JSON.stringify({ eol, final, blank }), async (t) => {
    const { p, area, check, apply } = await editMiddle(t, ['base'], { eol, final });
    const expected = blank ? [''] : [];
    await area.fill('');
    await check([]);
    if (blank) {
      await p.keyboard.press('Enter');
      await check(['']);
      await p.keyboard.press('Control+z');
      await check([]);
    }
    await p.keyboard.press('Control+z');
    await check(['base']);
    await p.keyboard.press('Control+Shift+z');
    await check([]);
    if (blank) await p.keyboard.press('Control+Shift+z');
    await check(expected);
    await area.fill('edited again');
    await p.keyboard.press('Control+z');
    await apply(expected);
  });
}

for (const [label, base, keys, expected] of [
  ['前面有文字', ['x', ''], ['Control+Home', 'Delete', 'y'], ['y', '']],
  ['後面有文字', ['', 'x'], ['Control+End', 'Backspace', 'y'], ['', 'y']],
  ['只刪掉文字', ['x', ''], ['Control+Home', 'Delete'], ['', '']],
  ['中間有文字', ['', 'x', ''], ['Control+Home', 'ArrowDown', 'Delete', 'y'], ['', 'y', '']],
  ['兩行都刪掉文字', ['x', 'z'], ['Control+Home', 'Delete', 'ArrowDown', 'Delete', 'y'], ['', 'y']],
  ['一行按 Enter', [''], ['Enter'], ['', '']],
  ['兩行合併', ['', ''], ['Control+Home', 'Delete'], ['']],
  ['全選刪除', ['', ''], ['Control+a', 'Delete'], []],
  ['空行按 Delete', [''], ['Delete'], []],
  ['空行按 Backspace', [''], ['Backspace'], []],
]) {
  test('合併空行編輯 ' + label, async (t) => {
    const { p, check, apply } = await editMiddle(t, base, { between: true, eol: '\n', final: true });
    await check(base);
    for (const key of keys) await p.keyboard.press(key);
    await check(expected);
    await p.keyboard.press('Control+z');
    await check(base);
    await p.keyboard.press('Control+Shift+z');
    await apply(expected);
  });
}

test('合併空行編輯 單一換行分隔兩行空行', async (t) => {
  const { area, apply } = await editMiddle(t, ['base']);
  await area.fill('\n');
  await apply(['', '']);
});

for (const [mode, count, expected, caret] of [
  ['Home', 1, ['x'], 1],
  ['End', 1, ['x'], 1],
  ['刪除', 1, [], 0],
  ['兩個衝突之間', 1, ['x'], 1],
  ['第二行', 3, ['', 'x', ''], 2],
  ['End', 2, ['', 'x'], 2],
  ['貼上', 3, ['', 'one', 'two', ''], 8],
  ['全選', 2, ['x'], 1],
  ['中文組字', 2, ['中文', ''], 2],
]) {
  test('合併空行打字 ' + mode + ' ' + count, async (t) => {
    const blank = Array(count).fill('');
    const { p, area, numbers, check, apply } = await editMiddle(t, blank, { between: mode === '兩個衝突之間' });
    await check(blank);
    if (mode === '貼上') {
      await p.evaluate(() => {
        const source = document.createElement('textarea');
        source.value = 'one\ntwo';
        document.body.append(source);
        source.select();
      });
      await p.keyboard.press('Control+c');
    }
    await area.focus();
    await p.keyboard.press(mode === 'End' ? 'Control+End' : 'Control+Home');
    if (mode === '第二行' || mode === '貼上') await p.keyboard.press('ArrowDown');
    if (mode === '全選') await p.keyboard.press('Control+a');
    if (mode === '中文組字') {
      const cdp = await p.context().newCDPSession(p);
      for (const text of ['ㄓ', '中', '中文']) {
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
        assert.equal(await numbers.count(), count);
      }
      await cdp.send('Input.insertText', { text: '中文' });
      await cdp.detach();
    } else if (mode === '貼上') await p.keyboard.press('Control+v');
    else await p.keyboard.type('x');
    if (mode === '刪除') {
      assert.equal(await area.inputValue(), 'x');
      await p.keyboard.press('Backspace');
    }
    await check(expected);
    assert.deepEqual(await area.evaluate((a) => [a.selectionStart, a.selectionEnd]), [caret, caret]);
    await p.keyboard.press('Control+z');
    await check(blank);
    await p.keyboard.press('Control+Shift+z');
    await apply(expected);
  });
}

for (const base of [[], [''], ['', ''], ['x']]) {
  test('合併取消組字後保留行數 ' + JSON.stringify(base), async (t) => {
    const { p, area, check, apply } = await editMiddle(t, base.length ? base : ['q'], { between: true });
    if (!base.length) await area.fill('');
    await p.keyboard.press('Control+End');
    const cdp = await p.context().newCDPSession(p);
    for (const text of ['ㄓ', '']) {
      await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    }
    await cdp.detach();
    await check(base);
    await apply(base);
  });
}

test('符號連結無法合併時，各入口都提示採用一側', { skip: process.platform === 'win32' }, async (t) => {
  const file = path.join(web, 'link-test');
  const target = path.join(web, 'link-target');
  fs.writeFileSync(target, 'mine\n');
  fs.symlinkSync('link-target', file);
  t.after(async () => {
    fs.unlinkSync(file);
    fs.unlinkSync(target);
    await updateIndex(['--force-remove', '--', 'link-test']);
  });
  await indexConflict('link-test', '120000', ['base', 'link-target', 'elsewhere']);
  await refresh();
  const row = conflictRow('link-test');
  const check = async (open) => {
    const n = app.calls.errors.length;
    await open();
    await h.until(() => app.calls.errors.length > n, 4000);
    assert.match(app.calls.errors[n], /link-test.*Accept Yours.*Accept Theirs/);
    assert.equal(read('link-target'), 'mine\n');
  };
  await check(async () => { await row.click({ button: 'right' }); await h.menu(cv, 'Merge…'); });
  await check(() => row.dblclick());
  const dialog = await nextPanel(() => cv.locator('.commit-resolve').first().click());
  const entry = dialog.page.locator('.conflicts-row', { hasText: 'link-test' });
  await entry.click();
  await check(() => dialog.page.locator('.conflicts-actions .button.primary').click());
  await check(() => entry.dblclick());
  dialog.panel.dispose();
  await dialog.page.close();
});

test('提交視窗與衝突清單直接採用被上層檔案擋住的刪除', async (t) => {
  const file = path.join(web, 'blocked');
  fs.writeFileSync(file, 'mine\n');
  t.after(async () => {
    fs.unlinkSync(file);
    await updateIndex(['--force-remove', '--', 'blocked/ours.txt', 'blocked/theirs.txt']);
  });
  await indexConflict('blocked/ours.txt', '100644', ['base', null, 'other']);
  await indexConflict('blocked/theirs.txt', '100644', ['base', 'ours', null]);
  await refresh();
  await conflictRow('ours.txt').click({ button: 'right' });
  await h.menu(cv, 'Accept Yours');
  await h.until(() => !conflicted().includes('blocked/ours.txt'), 5000);
  const dialog = await nextPanel(() => cv.locator('.commit-resolve').first().click());
  await dialog.page.locator('.conflicts-row', { hasText: 'theirs.txt' }).click();
  await dialog.page.locator('.conflicts-actions .button', { hasText: 'Accept Theirs' }).click();
  await h.until(() => !conflicted().includes('blocked/theirs.txt'), 5000);
  assert.equal(read('blocked'), 'mine\n');
  dialog.panel.dispose();
  await dialog.page.close();
});

test('沒有 webview 錯誤（Log、提交視窗、對話框分頁）', () => {
  assert.deepEqual(app.pageErrors(), []);
});
