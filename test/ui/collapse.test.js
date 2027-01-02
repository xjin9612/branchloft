// 長線性分支折疊：👁 選單全部收合／展開、點收合列展開、點分支線收合、右鍵選單、Enter、篩選時停用（對應 docs/TESTING.md）
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const h = require('./host');

let app;
let page;
let repo;
let branch;
let dir;

before(async () => {
  // 400 筆 commit：main 每 100 筆合併一條 5 筆的 feature 分支（分支最新一筆有標籤）
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branchloft-collapse-'));
  repo = path.join(dir, 'demo');
  execFileSync(process.execPath, [path.join(h.ROOT, 'scripts', 'make-large-repo.mjs'), repo, '400'], { stdio: 'ignore' });
  // 最新的一條 feature 分支：由新到舊 5 筆
  const name = h.git(repo, 'for-each-ref', '--sort=-refname', '--format=%(refname:short)', '--count=1', 'refs/heads/feature/');
  branch = h.git(repo, 'log', '--format=%s', '-5', name).split('\n');
  app = await h.launch(dir, { height: 600 });
  page = app.page;
});
after(async () => {
  if (app) await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const viewMenu = async (label) => {
  await page.locator('.filter-bar [title="View Options"]').click();
  await h.menu(page, label);
};
const search = async (text) => {
  const input = page.locator('.log-search input');
  await input.fill(text);
  await input.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.progress.active'));
};
const row = (text) => page.locator('.log-row:visible', { hasText: text }).first();
/** 設定捲動位置並等表格重繪（列在 requestAnimationFrame 中重填，馬上查詢會拿到捲動前的列） */
const scrollViewport = (top) =>
  page.evaluate(
    (y) =>
      new Promise((resolve) => {
        document.querySelector('.log-viewport').scrollTop = y;
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
    top,
  );
/** 往下捲直到看到符合的列（列是虛擬捲動，畫面外的不存在） */
async function scrollTo(locator) {
  for (let i = 0; i < 40; i++) {
    await scrollViewport(i * 300);
    if (await locator.count()) return locator;
  }
  throw new Error('捲到底都沒有找到');
}
/**
 * 找到列並捲到畫面中間，回傳指向那一列（依列索引）的 locator。
 * 列節點會在捲動時重複使用，直接點找到的節點可能點到換成別的 commit 的列；重新整理期間列會暫時消失，找不到時重試。
 */
const find = (locator) =>
  h.eventually(async () => {
    const found = await scrollTo(locator);
    const idx = await found.getAttribute('data-index', { timeout: 2000 });
    await scrollViewport(Math.max(0, Number(idx) * 22 - 200));
    const pinned = page.locator(`.log-row[data-index="${idx}"]`);
    if (!(await pinned.count())) throw new Error(`第 ${idx} 列沒有顯示`);
    return pinned;
  }, 20000);
const collapsedRow = () => page.locator('.log-row.is-collapsed:visible').first();

test('全部收合：分支最新與第一筆保留，中間 3 筆收成「⋯ 3 commits」', async () => {
  await viewMenu('Collapse Linear Branches');
  const collapsed = await find(collapsedRow());
  assert.equal((await collapsed.innerText()).trim(), '⋯ 3 commits');
  // 這條分支：最新（branch[0]）與第一筆（branch[4]）還在，中間三筆不在
  await find(row(branch[0]));
  assert.ok(await row(branch[4]).count(), '分支第一筆保留');
  const shown = await h.texts(page.locator('.log-row:visible .cell-subject-text'));
  for (const s of branch.slice(1, 4)) assert.ok(!shown.includes(s), `${s} 被收起`);
});

test('點收合列展開，並選取原本被收起的第一筆', async () => {
  await (await find(collapsedRow())).click({ position: { x: 300, y: 10 } });
  await find(row(branch[1]));
  assert.ok((await page.locator('.log-row.selected').innerText()).includes(branch[1]));
});

test('右鍵「收合這段線性分支」；收合列的右鍵「展開」與 Enter', async () => {
  await (await find(row(branch[2]))).click({ button: 'right', position: { x: 300, y: 10 } });
  await h.menu(page, 'Collapse Linear Branch');
  const collapsed = await find(collapsedRow());
  await collapsed.click({ button: 'right', position: { x: 300, y: 10 } });
  const items = await h.texts(page.locator('.context-menu .menu-item'));
  assert.deepEqual(items.map((x) => x.replace(/\s*Enter$/, '')), ['Expand Linear Branch']);
  // 選到收合列：右欄說明怎麼展開
  await h.eventually(async () => assert.match(await page.locator('.details-pane, .details').first().innerText(), /3 commits are collapsed/));
  await page.keyboard.press('Escape');
  // 鍵盤：選到收合列按 Enter 展開
  await page.locator('.log-viewport').focus();
  await page.keyboard.press('Enter');
  await find(row(branch[2]));
});

test('點分支線（中間 commit 的節點位置）收合那一段；其他地方點照常選取', async () => {
  const target = await find(row(branch[2]));
  // 分支在第二條 lane：x = 6（邊距）+ 14 + 7
  await target.click({ position: { x: 27, y: 11 } });
  await (await find(collapsedRow())).click({ position: { x: 300, y: 10 } });
  // 點標題文字只是選取
  await (await find(row(branch[2]))).click({ position: { x: 300, y: 10 } });
  assert.equal(await page.locator('.log-row.is-collapsed:visible').count(), 0);
});

test('全部展開；文字篩選時選單項目停用', async () => {
  await viewMenu('Collapse Linear Branches');
  await find(collapsedRow());
  await viewMenu('Expand Linear Branches');
  await h.eventually(async () => assert.equal(await page.locator('.log-row.is-collapsed').count(), 0));
  await search('change 1');
  await page.locator('.filter-bar [title="View Options"]').click();
  const item = page.locator('.context-menu .menu-item', { hasText: 'Collapse Linear Branches' });
  assert.ok(await item.evaluate((e) => e.classList.contains('disabled') || e.getAttribute('aria-disabled') === 'true'));
  await page.keyboard.press('Escape');
  await search('');
});

/**
 * 重新整理，並把記錄分成兩批送達：前 count(commits) 筆先到，during 執行完才送其餘的。
 */
async function refreshInTwo(count, during) {
  const { webview } = app.logView;
  const post = webview.postMessage;
  let release;
  const gate = new Promise((r) => (release = r));
  let id;
  const commits = [];
  webview.postMessage = async (m) => {
    if (m.type !== 'logBatch' || (id !== undefined && m.requestId !== id)) return post(m);
    id = m.requestId;
    commits.push(...m.commits);
    if (!m.done) return true;
    const n = count(commits);
    await post({ ...m, commits: commits.slice(0, n), done: false });
    await gate;
    return post({ ...m, commits: commits.slice(n) });
  };
  try {
    await page.locator('.filter-bar [title="Refresh"]').click();
    await h.until(async () => id !== undefined && (await page.locator('.log-row:visible').count()) > 0, '第一批');
    await page.waitForSelector('.progress.active', { state: 'attached' });
    await during();
    release();
    await page.waitForFunction(() => !document.querySelector('.progress.active'));
  } finally {
    release();
    webview.postMessage = post;
  }
}
const goTo = async (text) => {
  await page.keyboard.press('Control+G');
  await page.locator('.goto input').fill(text);
  await page.keyboard.press('Enter');
};
const selectedHashes = async () => (await page.locator('.log-row.selected:visible .cell-hash').allInnerTexts()).map((x) => x.trim());

test('載入中前往會被收合的 commit：後續資料載入後仍展開並選取', async () => {
  const merge = h.git(repo, 'rev-list', '--merges', '-1', 'main');
  const hash = h.git(repo, 'rev-parse', `${merge}^2~2`);
  await viewMenu('Collapse Linear Branches');
  await refreshInTwo((commits) => commits.findIndex((c) => c.hash === hash) + 1, async () => {
    await goTo(hash.slice(0, 10));
    await h.until(async () => hash.startsWith((await selectedHashes())[0] || '-'), '第一批就選取');
  });
  await h.until(async () => hash.startsWith((await selectedHashes())[0] || '-'), '載入完仍選取');
  await viewMenu('Expand Linear Branches');
});

test('載入中前往還沒載入的 commit，等待期間多選或改篩選：不再前往', async () => {
  const last = h.git(repo, 'rev-list', '--max-parents=0', 'main');
  let picked;
  await refreshInTwo(() => 20, async () => {
    await goTo(last.slice(0, 10));
    await page.locator('.log-row:visible').nth(1).click();
    await goTo(last.slice(0, 10));
    await page.locator('.log-row:visible').nth(3).click({ modifiers: ['Shift'] });
    await h.until(async () => (await selectedHashes()).length > 1, '多選');
    picked = await selectedHashes();
  });
  // 重新整理會還原捲動位置，選取的列可能不在畫面上
  await scrollViewport(0);
  assert.deepEqual(await selectedHashes(), picked);

  await refreshInTwo(() => 20, async () => {
    await goTo('0123456789abcdef');
    await page.locator('.log-search input').fill('commit');
    await page.locator('.log-search input').press('Enter');
  });
  assert.equal(await page.locator('.log-warning:not(.hidden)').count(), 0, '不在新的篩選提示');
  await search('');
});

test('沒有 webview 錯誤（Log、提交視窗、對話框分頁）', () => {
  assert.deepEqual(app.pageErrors(), []);
});
