// Shelf 的 git 層（對真實 git repository）：擱置、清單、取回（整筆／部分）、衝突、改名、刪除、匯出 patch
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, promises as fsp, readFileSync, symlinkSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import * as path from 'node:path';
import { GitRepository, ShelfKeptError } from '../src/git/repository';
import { buildPatch, parseFileDiff } from '../src/git/parsers';
import { shelveAcross, ShelveError } from '../src/shelf';
import { makeRepo } from './helpers';

/** 建立有一個 commit 的 repo，並在工作區留下三種變更：修改、刪除、未追蹤；另有一個不擱置的修改 */
async function setup() {
  const r = makeRepo();
  r.commit('init', { 'a.txt': 'a1\n', 'b.txt': 'b1\n', 'keep.txt': 'k1\n', 'gone.txt': 'g\n' });
  writeFileSync(path.join(r.dir, 'a.txt'), 'a2\n');
  writeFileSync(path.join(r.dir, 'keep.txt'), 'k2\n');
  writeFileSync(path.join(r.dir, 'new.txt'), 'n\n');
  unlinkSync(path.join(r.dir, 'gone.txt'));
  const repo = (await GitRepository.open('git', r.dir))!;
  const read = (f: string) => readFileSync(path.join(r.dir, f), 'utf8');
  return { ...r, repo, read };
}

for (const options of [{}, { pop: true }, { index: true }]) {
  test('diff.orderFile 遺失仍可套用儲藏 ' + JSON.stringify(options), async () => {
    const { repo, git, read } = await setup();
    await repo.stashPush('target', false);
    const [stash] = await repo.listStashes();
    git('add', 'new.txt');
    git('config', 'diff.orderFile', 'missing');
    await repo.stashApply(stash.hash, options);
    assert.equal(read('a.txt'), 'a2\n');
    assert.equal(git('show', ':new.txt'), 'n');
    assert.equal((await repo.listStashes()).length, options.pop ? 0 : 1);
  });
}

test('diff.orderFile 遺失仍可擱置與儲藏', async () => {
  const { repo, git, read } = await setup();
  git('add', 'new.txt');
  git('config', 'diff.orderFile', 'missing');
  for (const keep of [true, false]) {
    assert.ok(await repo.shelve('order' + keep, 'test', ['a.txt'], keep));
    assert.equal(read('a.txt'), keep ? 'a2\n' : 'a1\n');
    assert.equal(git('show', ':new.txt'), 'n');
  }
  await repo.stashPush('test', false);
  assert.equal((await repo.listStashes()).length, 1);
  assert.equal(await repo.hasChanges(true), false);
});

test('取消追蹤再 add -N 時儲藏與套用先提示，保留標記', async () => {
  const { repo, git, dir, read } = await setup();
  await repo.stashPush('target', false);
  const [stash] = await repo.listStashes();
  git('rm', '--cached', 'b.txt');
  writeFileSync(path.join(dir, 'b.txt'), 'later\n');
  git('add', '-N', 'b.txt');
  const state = () => [git('status', '--porcelain=v2'), git('ls-files', '-s'), read('b.txt'), read('a.txt'), git('stash', 'list')];
  const before = state();
  const hint = /git add -N.*b\.txt.*git add.*git restore --staged/;
  for (const options of [{ index: true }, {}, { pop: true }]) {
    await assert.rejects(repo.stashApply(stash.hash, options), hint);
    assert.deepEqual(state(), before);
  }
  await assert.rejects(repo.stashPush('test', true), hint);
  assert.deepEqual(state(), before);
});

test('取消追蹤再 add -N 辨識原本的空檔，排除真正的新增與刪除', async () => {
  const { commit, dir, git } = makeRepo();
  commit('init', { empty: '', gone: 'gone' });
  git('rm', '--cached', 'empty', 'gone');
  git('add', '-N', 'empty');
  writeFileSync(path.join(dir, 'added'), '');
  git('add', 'added');
  unlinkSync(path.join(dir, 'empty'));
  const repo = (await GitRepository.open('git', dir))!;
  assert.deepEqual((await repo.checkShelveSelection(['added', 'gone'])).intent, ['empty']);
});

for (const keep of [false, true]) {
  test('取消追蹤再 add -N 只擋選到該檔案的擱置 ' + keep, async () => {
    const { repo, git, dir, read } = await setup();
    git('rm', '--cached', 'b.txt');
    writeFileSync(path.join(dir, 'b.txt'), 'later\n');
    git('add', '-N', 'b.txt');
    const state = () => [git('status', '--porcelain=v2', '--', 'b.txt'), git('ls-files', '-s', 'b.txt'), read('b.txt')];
    const before = state();
    await assert.rejects(repo.shelve('blocked', 'test', ['a.txt', 'b.txt'], keep), /git add -N.*b\.txt.*git add.*git restore --staged/);
    assert.deepEqual(state(), before);
    assert.equal(read('a.txt'), 'a2\n');
    assert.deepEqual(await repo.listShelves(), []);
    assert.ok(await repo.shelve('ita', 'test', ['a.txt'], keep));
    assert.equal(read('a.txt'), keep ? 'a2\n' : 'a1\n');
    assert.deepEqual(state(), before);
  });

  test('未選的 add -N 不妨礙擱置與取回 ' + keep, async () => {
    const { repo, git, dir, read } = await setup();
    const k = '預備 [k]';
    writeFileSync(path.join(dir, k), 'later\n');
    git('add', '-N', '--', k);
    git('add', 'keep.txt', 'a.txt');
    writeFileSync(path.join(dir, 'a.txt'), 'working\n');
    git('rm', '--cached', 'gone.txt');
    const state = () => [git('ls-files', '-s'), git('status', '--porcelain=v2', '-uall'), read(k), read('a.txt')];
    const before = state();
    const paths = ['a.txt', 'gone.txt', 'new.txt'];
    await repo.shelve('ita', 'test', paths, keep);
    if (keep) assert.deepEqual(state(), before);
    else {
      assert.match(git('status', '--porcelain=v2', '--', k), /^1 \.A /);
      assert.equal(read(k), 'later\n');
      assert.equal(read('a.txt'), 'a1\n');
      const [s] = await repo.listShelves();
      await repo.unshelve(s, ['a.txt', 'gone.txt'], { untracked: ['new.txt'] });
      assert.deepEqual(await repo.restoreStaged(s, ['a.txt', 'gone.txt']), []);
      assert.deepEqual(state(), before);
    }
  });

  test('選到 add -N 時擱置前提示如何處理 ' + keep, async () => {
    const { repo, git, read } = await setup();
    git('add', '-N', 'new.txt');
    const before = git('status', '--porcelain=v2');
    await assert.rejects(repo.shelve('ita', 'test', ['a.txt', 'new.txt'], keep), /git add -N.*new\.txt.*git add.*git restore --staged/);
    assert.equal(git('status', '--porcelain=v2'), before);
    assert.equal(read('a.txt'), 'a2\n');
    assert.equal(read('new.txt'), 'n\n');
    assert.equal(git('stash', 'list'), '');
    assert.deepEqual(await repo.listShelves(), []);
  });
}

test('整筆取回保留未選的 add -N，包含工作區已刪除的項目', async () => {
  const { repo, git, dir, read } = await setup();
  writeFileSync(path.join(dir, 'absent'), '');
  git('add', '-N', 'new.txt', 'absent');
  unlinkSync(path.join(dir, 'absent'));
  const status = () => git('status', '--porcelain=v2');
  const before = status();
  await repo.shelve('ita', 'test', ['a.txt']);
  assert.equal(read('a.txt'), 'a1\n');
  const [s] = await repo.listShelves();
  await repo.unshelve(s);
  assert.equal(status(), before);
  assert.equal(read('new.txt'), 'n\n');
  assert.equal(read('a.txt'), 'a2\n');
});

test('整筆取回遇到衝突須保留三方版本與未選的 add -N', async () => {
  const { repo, git, dir } = await setup();
  git('add', '-N', 'new.txt');
  await repo.shelve('ita', 'test', ['a.txt']);
  const [s] = await repo.listShelves();
  writeFileSync(path.join(dir, 'a.txt'), 'another version\n');
  git('commit', '-qm', 'change', '--', 'a.txt');
  await assert.rejects(repo.unshelve(s));
  assert.equal(git('ls-files', '-u', '--', 'a.txt').split('\n').length, 3);
  assert.match(git('status', '--porcelain=v2', '--', 'new.txt'), /^1 \.A /);
});

test('建立擱置失敗時還原工作區和暫存版本，保留 add -N', async () => {
  const { repo, git, dir, read } = await setup();
  git('add', '-N', 'new.txt');
  git('add', 'a.txt', 'gone.txt');
  writeFileSync(path.join(dir, 'a.txt'), 'working\n');
  const before = git('status', '--porcelain=v2');
  failWhen(repo, (args) => args[0] === 'update-ref' && args.includes('refs/branchloft/shelf/ita'));
  await assert.rejects(repo.shelve('ita', 'test', ['a.txt', 'gone.txt']), /模擬失敗/);
  assert.equal(git('status', '--porcelain=v2'), before);
  assert.equal(git('show', ':a.txt'), 'a2');
  assert.equal(read('a.txt'), 'working\n');
  assert.equal(read('new.txt'), 'n\n');
  assert.equal(git('stash', 'list'), '');
  assert.deepEqual(await repo.listShelves(), []);
});

test('儲藏取回遇到 add -N 先提示，避免還原索引時遺失標記', async () => {
  const { repo, git, read } = await setup();
  await repo.stashPush('test', false);
  const [stash] = await repo.listStashes();
  git('add', '-N', 'new.txt');
  const before = git('status', '--porcelain=v2');
  for (const index of [true, false]) {
    await assert.rejects(repo.stashApply(stash.hash, { index, pop: true }), /git add -N.*new\.txt/);
    assert.equal(git('status', '--porcelain=v2'), before);
    assert.equal(read('new.txt'), 'n\n');
    assert.equal((await repo.listStashes())[0].hash, stash.hash);
  }
});

test('儲藏的三種模式遇到 add -N 都先提示，不移動檔案', async () => {
  const { repo, git, read } = await setup();
  git('add', '-N', 'new.txt');
  const before = git('status', '--porcelain=v2');
  for (const [include, keep] of [[false, false], [true, false], [false, true]]) {
    await assert.rejects(repo.stashPush('test', include, keep), /git add -N.*new\.txt.*git restore --staged/);
    assert.equal(git('status', '--porcelain=v2'), before);
    assert.equal(read('new.txt'), 'n\n');
    assert.equal(git('stash', 'list'), '');
  }
});

test('擱置選取的檔案（含刪除與未追蹤）：從工作區移除、不出現在 stash 清單；取回後恢復', async () => {
  const { repo, git, read, dir } = await setup();
  const hash = await repo.shelve('s1', '功能 X', ['a.txt', 'gone.txt', 'new.txt']);
  assert.ok(hash);
  assert.equal(read('a.txt'), 'a1\n');
  assert.ok(existsSync(path.join(dir, 'gone.txt')), '刪除被擱置，檔案回來');
  assert.ok(!existsSync(path.join(dir, 'new.txt')), '未追蹤檔案被擱置');
  assert.equal(read('keep.txt'), 'k2\n', '沒選的變更不動');
  assert.equal(git('stash', 'list'), '', '不在 stash 清單');

  const [shelf] = await repo.listShelves();
  assert.equal(shelf.id, 's1');
  assert.equal(shelf.name, '功能 X');
  assert.equal(shelf.hash, hash);
  const files = await repo.getStashFiles(shelf);
  assert.deepEqual(files.map((f) => `${f.status} ${f.path}${f.untracked ? ' (untracked)' : ''}`).sort(), ['A new.txt (untracked)', 'D gone.txt', 'M a.txt']);

  await repo.unshelve(shelf);
  assert.equal(read('a.txt'), 'a2\n');
  assert.ok(!existsSync(path.join(dir, 'gone.txt')));
  assert.equal(read('new.txt'), 'n\n');
  assert.equal((await repo.listShelves()).length, 1, '取回不會自動刪除');
});

test('沒選的已暫存檔案不會被記進擱置，也留在暫存區（git stash push 會記下整個暫存區）', async () => {
  const { repo, git, dir, read } = await setup();
  writeFileSync(path.join(dir, 'staged.txt'), 's\n');
  git('add', 'staged.txt');
  git('add', 'keep.txt');
  await repo.shelve('s1', 'x', ['a.txt']);
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => `${f.status} ${f.path}`), ['M a.txt'], '只有選的檔案');
  assert.deepEqual(git('diff', '--cached', '--name-only').split('\n').sort(), ['keep.txt', 'staged.txt'], '沒選的仍在暫存區');
  assert.equal(read('a.txt'), 'a1\n');
  await repo.unshelve(shelf, ['a.txt']);
  assert.equal(read('a.txt'), 'a2\n');
  // keepChanges 也只記選的檔案
  await repo.shelve('s2', 'y', ['a.txt'], true);
  const s2 = (await repo.listShelves()).find((s) => s.id === 's2')!;
  assert.deepEqual((await repo.getStashFiles(s2)).map((f) => f.path), ['a.txt']);
  assert.equal(read('a.txt'), 'a2\n');
});

test('沒有可擱置的變更時回傳 undefined，不留下任何 ref', async () => {
  const { repo } = await setup();
  assert.equal(await repo.shelve('s1', 'x', ['b.txt']), undefined);
  assert.deepEqual(await repo.listShelves(), []);
});

test('keepChanges：擱置後工作區保持原樣', async () => {
  const { repo, read, dir } = await setup();
  assert.ok(await repo.shelve('s1', 'x', ['a.txt', 'new.txt'], true));
  assert.equal(read('a.txt'), 'a2\n');
  assert.ok(existsSync(path.join(dir, 'new.txt')));
  assert.equal((await repo.listShelves()).length, 1);
});

test('只取回部分檔案：已追蹤與未追蹤分別取回；未追蹤檔案已存在時中止', async () => {
  const { repo, read, dir } = await setup();
  await repo.shelve('s1', 'x', ['a.txt', 'new.txt']);
  const [shelf] = await repo.listShelves();
  await repo.unshelve(shelf, ['a.txt']);
  assert.equal(read('a.txt'), 'a2\n');
  assert.ok(!existsSync(path.join(dir, 'new.txt')), '沒選的未追蹤檔案不取回');
  await repo.unshelve(shelf, ['new.txt']);
  assert.equal(read('new.txt'), 'n\n');
  await assert.rejects(repo.unshelve(shelf, ['new.txt']), /Already exists/);
});

test('工作區有同一檔案未提交的修改時，整筆與部分取回都中止（不覆蓋）', async () => {
  const { repo, read } = await setup();
  await repo.shelve('s1', 'x', ['a.txt']);
  writeFileSync(path.join(repo.root, 'a.txt'), 'a3\n');
  const [shelf] = await repo.listShelves();
  await assert.rejects(repo.unshelve(shelf));
  await assert.rejects(repo.unshelve(shelf, ['a.txt']));
  assert.equal(read('a.txt'), 'a3\n', '未提交的修改保留');
});

test('部分取回遇到衝突時留下衝突標記', async () => {
  const { repo, read, git } = await setup();
  await repo.shelve('s1', 'x', ['a.txt']);
  // 已提交的內容與 shelf 衝突（工作區乾淨，三方合併才會寫入衝突標記）
  writeFileSync(path.join(repo.root, 'a.txt'), 'a3\n');
  git('commit', '-q', '-am', 'change a');
  const [shelf] = await repo.listShelves();
  await assert.rejects(repo.unshelve(shelf, ['a.txt']));
  assert.match(read('a.txt'), /^<<<<<<< /m);
});

test('部分取回改用三方合併時不動暫存區；使用者的 diff 設定不影響取回與匯出', async () => {
  const r = makeRepo();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}\n`);
  const text = (changes: Record<number, string>) => lines.map((l, i) => changes[i + 1] ?? l).join('');
  r.commit('base', { 'a.txt': text({}) });
  r.git('config', 'diff.noprefix', 'true');
  r.git('config', 'diff.context', '0');
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'a.txt'), text({ 10: 'SHELVED\n' }));
  await repo.shelve('s1-abc', 'x', ['a.txt']);
  const [shelf] = await repo.listShelves();
  assert.match((await repo.shelfPatch(shelf)).toString('utf8'), /^diff --git a\/a\.txt b\/a\.txt$/m);
  r.commit('near', { 'a.txt': text({ 8: 'NEAR\n' }) });
  await repo.unshelve(shelf, ['a.txt']);
  assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), text({ 8: 'NEAR\n', 10: 'SHELVED\n' }));
  assert.equal(r.git('diff', '--cached', '--name-only'), '');
});

test('改名保留內容與時間；刪除移除 ref', async () => {
  const { repo } = await setup();
  await repo.shelve('s1', '舊名', ['a.txt', 'new.txt']);
  const [before] = await repo.listShelves();
  await repo.renameShelf('s1', '新名稱');
  const [after] = await repo.listShelves();
  assert.equal(after.name, '新名稱');
  assert.equal(after.time, before.time);
  assert.deepEqual(after.parents, before.parents);
  assert.deepEqual(await repo.getStashFiles(after), await repo.getStashFiles(before));
  await repo.dropShelf('s1');
  assert.deepEqual(await repo.listShelves(), []);
});

test('匯出 patch：在乾淨的工作區以 git apply 套用，得到相同的變更（含未追蹤檔案與刪除）', async () => {
  const { repo, read, git, dir } = await setup();
  await repo.shelve('s1', 'x', ['a.txt', 'gone.txt', 'new.txt']);
  const [shelf] = await repo.listShelves();
  const patch = await repo.shelfPatch(shelf);
  const file = path.join(dir, '..', `${path.basename(dir)}.patch`);
  writeFileSync(file, patch);
  git('checkout', '-q', '--', 'keep.txt');
  git('apply', file);
  assert.equal(read('a.txt'), 'a2\n');
  assert.equal(read('new.txt'), 'n\n');
  assert.ok(!existsSync(path.join(dir, 'gone.txt')));
});

test('從擱置移除部分檔案：重建後只剩其餘檔案、時間不變、不動工作區；全部移除時整筆刪除', async () => {
  const { repo, read } = await setup();
  await repo.shelve('s1', 'x', ['a.txt', 'gone.txt', 'new.txt']);
  const [before] = await repo.listShelves();
  assert.equal(await repo.removeFromShelf('s1', ['a.txt', 'new.txt']), 'kept');
  const [after] = await repo.listShelves();
  assert.equal(after.name, 'x');
  assert.equal(after.time, before.time);
  assert.deepEqual((await repo.getStashFiles(after)).map((f) => `${f.status} ${f.path}`), ['D gone.txt'], '只剩刪除的檔案，未追蹤的 parent 也移除');
  assert.equal(after.parents.length, 2, '沒有未追蹤檔案時只有兩個 parent');
  assert.equal(read('a.txt'), 'a1\n', '不動工作區');
  // 剩下的仍可取回
  await repo.unshelve(after, ['gone.txt']);
  assert.equal(await repo.removeFromShelf('s1', ['gone.txt']), 'dropped');
  assert.deepEqual(await repo.listShelves(), []);
});

/** 有兩段相隔很遠修改的檔案，回傳只含第一段的 patch（與提交視窗逐段選取相同的組法） */
async function twoHunks(from?: number, to?: number) {
  const r = await setup();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  // 只提交 m.txt（setup 留下的其他修改要保留在工作區）
  writeFileSync(path.join(r.dir, 'm.txt'), `${lines.join('\n')}\n`);
  if (from) chmodSync(path.join(r.dir, 'm.txt'), from);
  r.git('add', 'm.txt');
  r.git('commit', '-q', '-m', 'add m');
  const changed = [...lines];
  changed[1] = 'line 2 CHANGED';
  changed[17] = 'line 18 CHANGED';
  writeFileSync(path.join(r.dir, 'm.txt'), `${changed.join('\n')}\n`);
  if (to) chmodSync(path.join(r.dir, 'm.txt'), to);
  const raw = await r.repo.rawFileDiff('m.txt');
  const d = parseFileDiff(raw.toString('latin1'));
  assert.equal(d.hunks.length, 2);
  const first = Buffer.from(buildPatch(d.header, d.hunks, new Set([d.hunks[0].index]))!, 'latin1');
  return { ...r, first };
}

test('只擱置部分段落：只有選的段落進擱置並從工作區移除，另一段留著；取回後兩段都在', async () => {
  const { repo, read, first } = await twoHunks();
  assert.ok(await repo.shelve('p1', 'part', ['a.txt'], false, [{ path: 'm.txt', patch: first }]));
  assert.doesNotMatch(read('m.txt'), /line 2 CHANGED/, '選的段落移除');
  assert.match(read('m.txt'), /line 18 CHANGED/, '沒選的段落留著');
  assert.equal(read('a.txt'), 'a1\n', '整個檔案的部分也擱置');
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => f.path).sort(), ['a.txt', 'm.txt']);
  const patch = (await repo.shelfPatch(shelf)).toString('utf8');
  assert.match(patch, /line 2 CHANGED/);
  assert.doesNotMatch(patch, /line 18 CHANGED/, '擱置只有選的段落');
  await repo.unshelve(shelf, ['a.txt', 'm.txt']);
  assert.match(read('m.txt'), /line 2 CHANGED/);
  assert.match(read('m.txt'), /line 18 CHANGED/);
  assert.equal(read('a.txt'), 'a2\n');
});

test('只擱置部分段落（沒有整個檔案）；keepChanges 時工作區不動', async () => {
  const { repo, read, first } = await twoHunks();
  assert.ok(await repo.shelve('p1', 'only part', [], true, [{ path: 'm.txt', patch: first }]));
  assert.match(read('m.txt'), /line 2 CHANGED/, 'keepChanges：工作區不動');
  const [shelf] = await repo.listShelves();
  assert.equal(shelf.name, 'only part');
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => f.path), ['m.txt']);
});

test('apply.ignoreWhitespace 不得讓擱置移除選取後新增的空白', async () => {
  const { repo, read, first, dir, git } = await twoHunks();
  git('config', 'apply.ignoreWhitespace', 'change');
  const edited = read('m.txt').replace('line 2 CHANGED', 'line  2 CHANGED');
  writeFileSync(path.join(dir, 'm.txt'), edited);
  await assert.rejects(repo.shelve('p1', 'x', ['a.txt'], false, [{ path: 'm.txt', patch: first }]));
  assert.deepEqual(await repo.listShelves(), []);
  assert.equal(read('m.txt'), edited);
  assert.equal(read('a.txt'), 'a2\n');
});

test('部分段落無法從工作區移除時什麼都不做：沒有擱置、工作區不變（整個檔案的部分也不動）', async () => {
  const { repo, read, first, dir } = await twoHunks();
  // 選段落之後檔案又改了那一段
  writeFileSync(path.join(dir, 'm.txt'), read('m.txt').replace('line 2 CHANGED', 'line 2 AGAIN'));
  await assert.rejects(repo.shelve('p1', 'x', ['a.txt'], false, [{ path: 'm.txt', patch: first }]));
  assert.deepEqual(await repo.listShelves(), []);
  assert.match(read('m.txt'), /line 2 AGAIN/);
  assert.equal(read('a.txt'), 'a2\n');
});

/** 讓符合條件的 git 指令失敗，其餘照常執行 */
function failWhen(repo: GitRepository, match: (args: string[]) => boolean): void {
  const target = repo as unknown as { run: (args: string[], ...rest: unknown[]) => Promise<string> };
  const run = target.run.bind(repo);
  target.run = (args, ...rest) => (match(args) ? Promise.reject(new Error(`模擬失敗：${args.slice(0, 2).join(' ')}`)) : run(args, ...rest));
}
const isApply = (args: string[]) => args[0] === 'stash' && args[1] === 'apply';

test('keepChanges 第一次放不回工作區時：再還原一次，不留下擱置', async () => {
  const { repo, read, git, dir } = await setup();
  let failures = 1;
  failWhen(repo, (args) => isApply(args) && failures-- > 0);
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'new.txt'], true), /模擬失敗/);
  assert.equal(read('a.txt'), 'a2\n');
  assert.ok(existsSync(path.join(dir, 'new.txt')), '未追蹤檔案也還原');
  assert.deepEqual(await repo.listShelves(), []);
  assert.equal(git('stash', 'list'), '');
});

test('keepChanges 完全放不回工作區時：保留擱置，內容可以取回', async () => {
  const { repo, read, dir } = await setup();
  failWhen(repo, isApply);
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'new.txt'], true), ShelfKeptError);
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => f.path).sort(), ['a.txt', 'new.txt']);
  await (await GitRepository.open('git', dir))!.unshelve(shelf);
  assert.equal(read('a.txt'), 'a2\n');
  assert.equal(read('new.txt'), 'n\n');
});

test('整個檔案已移走後，部分段落套不進擱置：工作區還原、不留下擱置；放不回去時保留整個檔案的部分', async () => {
  const bad = Buffer.from('diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -1 +1 @@\n-不存在的內容\n+x\n');
  const ok = await twoHunks();
  // keepChanges 不會先檢查 patch，失敗發生在檔案移走之後
  await assert.rejects(ok.repo.shelve('p1', 'x', ['a.txt'], true, [{ path: 'm.txt', patch: bad }]));
  assert.equal(ok.read('a.txt'), 'a2\n');
  assert.deepEqual(await ok.repo.listShelves(), []);

  const stuck = await twoHunks();
  failWhen(stuck.repo, isApply);
  await assert.rejects(stuck.repo.shelve('p1', 'x', ['a.txt'], true, [{ path: 'm.txt', patch: bad }]), ShelfKeptError);
  const [shelf] = await stuck.repo.listShelves();
  assert.deepEqual((await stuck.repo.getStashFiles(shelf)).map((f) => f.path), ['a.txt']);
});

test('拒絕不合法的 id 與路徑', async () => {
  const { repo } = await setup();
  await assert.rejects(repo.shelve('../x', 'x', ['a.txt']), /Invalid shelf id/);
  await assert.rejects(repo.shelve('s1', 'x', ['../a.txt']), /Invalid path/);
  await assert.rejects(repo.dropShelf('-d'), /Invalid shelf id/);
});

type RunHook = (args: string[], run: () => Promise<string>) => Promise<string>;
/** 在 git 指令前後插入動作，用來固定兩個操作交錯的順序 */
function hookRun(repo: GitRepository, hook: RunHook): void {
  const target = repo as unknown as { run: (args: string[], ...rest: unknown[]) => Promise<string> };
  const run = target.run.bind(repo);
  target.run = (args, ...rest) => hook(args, () => run(args, ...rest));
}
const until = async (ok: () => boolean, timeout: number) => {
  for (const end = Date.now() + timeout; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
};

test('兩次擱置重疊：兩筆都留在擱置，不留下 stash', async () => {
  const { repo, git, dir } = await setup();
  const count = () => git('stash', 'list').split('\n').filter(Boolean).length;
  let overlapped = false;
  hookRun(repo, async (args, run) => {
    if (args[0] === 'stash' && args[1] === 'drop' && !overlapped) {
      await until(() => count() === 2, 1000);
      overlapped = true;
    } else if (args[0] === 'rev-parse' && args.includes('refs/stash') && count() === 2) await until(() => count() < 2, 1000);
    return run();
  });
  const first = repo.shelve('s1', 'first', ['new.txt']);
  await until(() => !existsSync(path.join(dir, 'new.txt')), 10000);
  writeFileSync(path.join(dir, 'second.txt'), '2\n');
  await Promise.all([first, repo.shelve('s2', 'second', ['second.txt'])]);
  const files = await Promise.all((await repo.listShelves()).map(async (s) => `${s.id}:${(await repo.getStashFiles(s)).map((f) => f.path).join()}`));
  assert.deepEqual(files.sort(), ['s1:new.txt', 's2:second.txt']);
  assert.equal(count(), 0);
});

test('擱置期間其他程式新增 stash：不會刪掉那一筆', async () => {
  const { repo, git, read, dir } = await setup();
  let once = true;
  hookRun(repo, async (args, run) => {
    if (args[0] === 'stash' && args[1] === 'drop' && once) {
      once = false;
      git('stash', 'push', '-q', '-m', 'mine', '--', 'keep.txt');
    }
    return run();
  });
  await repo.shelve('s1', 'x', ['a.txt', 'new.txt']);
  assert.match(git('stash', 'list'), /^stash@\{0\}: On main: mine$/, '只剩其他程式的那筆');
  git('stash', 'pop', '-q');
  assert.equal(read('keep.txt'), 'k2\n');
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => f.path).sort(), ['a.txt', 'new.txt']);
  assert.ok(!existsSync(path.join(dir, 'new.txt')));
});

const isRewrite = (args: string[]) => args[0] === 'log' && args.some((a) => a.startsWith('--format=%P'));

test('持續讀不到 stash 時指出變更所在的 stash 訊息', async () => {
  const { repo, git } = await setup();
  failWhen(repo, (args) => args[0] === 'stash' && args[1] === 'list');
  await assert.rejects(repo.shelve('s1', 'work', ['a.txt', 'new.txt']),
    (e) => e instanceof ShelfKeptError && /stash.*shelf:s1 work/.test(e.message));
  assert.match(git('stash', 'list'), /shelf:s1 work/);
  assert.equal(git('show', 'stash:a.txt'), 'a2');
  assert.equal(git('show', 'stash^3:new.txt'), 'n');
  assert.deepEqual(await repo.listShelves(), []);
});

for (const keep of [false, true]) {
  const mode = keep ? '保留工作區' : '一般擱置';
  test('未暫存刪除時查詢 stash 失敗可直接重試：' + mode, async () => {
    const { repo, git, dir, read } = await setup();
    git('add', 'a.txt', 'keep.txt');
    writeFileSync(path.join(dir, 'a.txt'), 'working\n');
    writeFileSync(path.join(dir, 'keep.txt'), 'unselected\n');
    const paths = ['a.txt', 'new.txt', 'gone.txt'];
    const state = () => [git('ls-files', '-s'), git('status', '--porcelain=v2', '-uall'), read('a.txt'), read('keep.txt'), read('new.txt')];
    const before = state();
    let failures = 1;
    failWhen(repo, (args) => args[0] === 'stash' && args[1] === 'list' && failures-- > 0);
    await assert.rejects(repo.shelve('s', 'test', paths, keep), /模擬失敗/);
    assert.deepEqual(state(), before);
    assert.equal(git('stash', 'list'), '');
    assert.deepEqual(await repo.listShelves(), []);
    assert.ok(await repo.shelve('s', 'test', paths, keep));
    if (keep) assert.deepEqual(state(), before);
    else assert.equal(read('gone.txt'), 'g\n');
  });

  for (const other of ['只有刪除', '另有修改', '另有暫存後再改']) {
    test('重建擱置失敗時還原已暫存的刪除並可重試：' + mode + '、' + other, async () => {
      const { repo, git, dir, read } = await setup();
      git('add', 'gone.txt', 'keep.txt');
      writeFileSync(path.join(dir, 'keep.txt'), 'unselected\n');
      if (other === '另有暫存後再改') {
        git('add', 'a.txt');
        writeFileSync(path.join(dir, 'a.txt'), 'working\n');
      }
      const paths = other === '只有刪除' ? ['gone.txt'] : ['gone.txt', 'a.txt'];
      const state = () => [
        git('ls-files', '-s'), git('status', '--porcelain=v2', '-uall'),
        existsSync(path.join(dir, 'gone.txt')), ...['a.txt', 'b.txt', 'keep.txt', 'new.txt'].map(read),
      ];
      const before = state();
      let failures = 1;
      failWhen(repo, (args) => isRewrite(args) && failures-- > 0);
      await assert.rejects(repo.shelve('s', 'test', paths, keep), /模擬失敗/);
      assert.deepEqual(state(), before);
      assert.equal(git('stash', 'list'), '');
      assert.deepEqual(await repo.listShelves(), []);

      const hash = await repo.shelve('s', 'test', paths, keep);
      assert.ok(hash);
      assert.equal(git('ls-tree', hash + '^2', '--', 'gone.txt'), '');
      if (keep) assert.deepEqual(state(), before);
      else assert.equal(read('gone.txt'), 'g\n');
    });
  }

  test('查詢 stash 失敗時還原已暫存的刪除：' + mode, async () => {
    const { repo, git, dir, read } = await setup();
    git('add', 'gone.txt', 'a.txt');
    writeFileSync(path.join(dir, 'a.txt'), 'working\n');
    const index = git('ls-files', '-s');
    let failures = 1;
    failWhen(repo, (args) => args[0] === 'stash' && args[1] === 'list' && failures-- > 0);
    await assert.rejects(repo.shelve('s', 'test', ['gone.txt', 'a.txt'], keep), /模擬失敗/);
    assert.equal(existsSync(path.join(dir, 'gone.txt')), false);
    assert.equal(read('a.txt'), 'working\n');
    assert.equal(git('ls-files', '-s'), index);
    assert.equal(git('stash', 'list'), '');
    assert.deepEqual(await repo.listShelves(), []);
  });

  test('重建擱置失敗時保護外部建立的同名檔案：' + mode, async () => {
    const { repo, git, read, dir } = await setup();
    git('add', 'gone.txt', 'a.txt');
    writeFileSync(path.join(dir, 'a.txt'), 'working\n');
    const index = git('ls-files', '-s');
    failWhen(repo, (args) => {
      if (!isRewrite(args)) return false;
      writeFileSync(path.join(dir, 'gone.txt'), 'mine\n');
      return true;
    });
    await assert.rejects(repo.shelve('s', 'test', ['gone.txt', 'a.txt'], keep),
      (e) => e instanceof ShelfKeptError && String(e.restoreError).includes('gone.txt'));
    assert.equal(read('gone.txt'), 'mine\n');
    assert.equal(git('ls-files', '-s'), index);
    const [shelf] = await repo.listShelves();
    assert.equal(git('show', shelf.hash + ':a.txt'), 'working');
    assert.equal(git('show', shelf.hash + '^2:a.txt'), 'a2');
    assert.equal(git('ls-tree', shelf.hash, '--', 'gone.txt'), '');
  });
}

test('變更已離開工作區、整理擱置內容時失敗：工作區還原，不留下擱置與 stash', async () => {
  const { repo, read, git, dir } = await setup();
  writeFileSync(path.join(dir, 'staged.txt'), 's\n');
  git('add', 'staged.txt');
  failWhen(repo, isRewrite);
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'new.txt']), /模擬失敗/);
  assert.equal(read('a.txt'), 'a2\n');
  assert.equal(read('new.txt'), 'n\n');
  assert.equal(git('diff', '--cached', '--name-only'), 'staged.txt', '暫存區不變');
  assert.equal(git('stash', 'list'), '');
  assert.deepEqual(await repo.listShelves(), []);
});

test('整理擱置內容時失敗、工作區也放不回去：保留成擱置，可以取回', async () => {
  const { repo, read, git, dir } = await setup();
  failWhen(repo, (args) => isRewrite(args) || isApply(args));
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'new.txt']), ShelfKeptError);
  assert.equal(git('stash', 'list'), '');
  const other = (await GitRepository.open('git', dir))!;
  const [shelf] = await other.listShelves();
  await other.unshelve(shelf);
  assert.equal(read('a.txt'), 'a2\n');
  assert.equal(read('new.txt'), 'n\n');
});

// Windows 沒有以權限禁止改寫檔案的簡單做法；root 不受目錄權限限制
test('stash push 寫入清單後改不動工作區：變更不會只留在 stash', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': 'a1\n', 'locked/t.txt': 't1\n' });
  const locked = path.join(r.dir, 'locked');
  writeFileSync(path.join(r.dir, 'a.txt'), 'a2\n');
  writeFileSync(path.join(locked, 't.txt'), 't2\n');
  const repo = (await GitRepository.open('git', r.dir))!;
  chmodSync(locked, 0o555);
  try {
    await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'locked/t.txt']), ShelfKeptError);
  } finally {
    chmodSync(locked, 0o755);
  }
  assert.equal(r.git('stash', 'list'), '');
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getStashFiles(shelf)).map((f) => f.path).sort(), ['a.txt', 'locked/t.txt']);
});

const isSave = (args: string[]) => args[0] === 'update-ref' && args[1] === '-m';

test('擱置的 ref 寫不進去、工作區也放不回去：變更留在 stash 清單', async () => {
  const { repo, git, read } = await setup();
  failWhen(repo, (args) => isSave(args) || isApply(args));
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'new.txt']), ShelfKeptError);
  assert.match(git('stash', 'list'), /shelf:s1 x/);
  git('stash', 'pop', '-q');
  assert.equal(read('a.txt'), 'a2\n');
  assert.equal(read('new.txt'), 'n\n');
});

test('stash push 只完成一半、擱置的 ref 也寫不進去：變更留在 stash 清單', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': 'a1\n', 'locked/t.txt': 't1\n' });
  writeFileSync(path.join(r.dir, 'a.txt'), 'a2\n');
  writeFileSync(path.join(r.dir, 'locked/t.txt'), 't2\n');
  const repo = (await GitRepository.open('git', r.dir))!;
  failWhen(repo, isSave);
  chmodSync(path.join(r.dir, 'locked'), 0o555);
  try {
    await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'locked/t.txt']));
  } finally {
    chmodSync(path.join(r.dir, 'locked'), 0o755);
  }
  assert.match(r.git('stash', 'list'), /shelf:s1 x/);
});

/** 兩個檔案各擱置一段；備份 keep.txt 之後它又被其他程式改掉，使第二個檔案移除失敗 */
async function secondPartialFails(editFirst = false, executable = false) {
  const r = await twoHunks(undefined, executable ? 0o755 : undefined);
  r.git('checkout', '-q', '--', 'keep.txt');
  writeFileSync(path.join(r.dir, 'keep.txt'), 'k2\n');
  const d = parseFileDiff((await r.repo.rawFileDiff('keep.txt')).toString('latin1'));
  const keep = Buffer.from(buildPatch(d.header, d.hunks, new Set([d.hunks[0].index]))!, 'latin1');
  // git 回傳的根目錄可能與暫存資料夾的寫法不同（連結、Windows 短檔名）
  const target = path.join(r.repo.root, 'keep.txt');
  const readFile = fsp.readFile;
  const shelve = async () => {
    const read = mock.method(fsp, 'readFile', async (file: string) => {
      const data = await readFile(file);
      if (file === target) {
        writeFileSync(target, 'edited\n');
        if (editFirst) writeFileSync(path.join(r.dir, 'm.txt'), 'edited first\n');
      }
      return data;
    });
    try {
      return await r.repo.shelve('p1', 'x', [], false, [{ path: 'm.txt', patch: r.first }, { path: 'keep.txt', patch: keep }]);
    } finally {
      read.mock.restore();
    }
  };
  return { ...r, shelve };
}

test('部分段落移除到一半失敗：已移除的恢復，其他程式剛改的內容不覆蓋', async () => {
  const { repo, read, shelve } = await secondPartialFails();
  await assert.rejects(shelve());
  assert.match(read('m.txt'), /line 2 CHANGED/);
  assert.equal(read('keep.txt'), 'edited\n');
  assert.deepEqual(await repo.listShelves(), []);
});

test('部分段落移除到一半失敗，已移除的檔案又被修改：不覆寫新修改，保留擱置', async () => {
  const { repo, read, shelve } = await secondPartialFails(true);
  await assert.rejects(shelve(), ShelfKeptError);
  assert.equal(read('m.txt'), 'edited first\n');
  assert.deepEqual((await repo.listShelves()).map((s) => s.id), ['p1']);
});

test('部分段落移除到一半失敗、檔案也恢復不了：保留擱置', async () => {
  const { repo, shelve } = await secondPartialFails();
  const write = mock.method(fsp, 'writeFile', () => Promise.reject(new Error('模擬磁碟錯誤')));
  try {
    await assert.rejects(shelve(), ShelfKeptError);
  } finally {
    write.mock.restore();
  }
  assert.deepEqual((await repo.listShelves()).map((s) => s.id), ['p1']);
});

for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
  test('部分擱置換檔短暫被占用，重試後只移除選取段落 ' + code, async (t) => {
    const { repo, git, first, read } = await twoHunks();
    const before = read('m.txt');
    const rename = fsp.rename;
    let attempts = 0;
    t.mock.method(fsp, 'rename', async (from: string, to: string) => {
      if (to === path.join(repo.root, 'm.txt') && ++attempts === 1) throw Object.assign(new Error('busy'), { code });
      return rename(from, to);
    });
    const hash = await repo.shelve('retry', 'x', [], false, [{ path: 'm.txt', patch: first }]);
    assert.equal(attempts, 2);
    assert.equal(read('m.txt'), before.replace('line 2 CHANGED', 'line 2'));
    assert.equal(git('show', hash + ':m.txt'), before.replace('line 18 CHANGED', 'line 18').trim());
    assert.equal((await repo.listShelves()).length, 1);
  });
}

for (const scenario of ['改檔', '持續占用', '其他錯誤']) {
  test('部分擱置換檔失敗保留最新內容並清理暫存檔 ' + scenario, async (t) => {
    const { repo, git, first, read } = await twoHunks();
    const target = path.join(repo.root, 'm.txt');
    const before = read('m.txt');
    const edited = before.replace('line 18 CHANGED', 'line 18 UPDATED');
    const index = git('ls-files', '-s');
    const rename = fsp.rename;
    let attempts = 0;
    t.mock.method(fsp, 'rename', async (from: string, to: string) => {
      if (to !== target) return rename(from, to);
      attempts++;
      if (scenario === '改檔' && attempts === 2) writeFileSync(target, edited);
      throw Object.assign(new Error('rename failed'), { code: scenario === '其他錯誤' ? 'EIO' : 'EBUSY' });
    });
    await assert.rejects(repo.shelve('retry', 'x', [], false, [{ path: 'm.txt', patch: first }]),
      scenario === '改檔' ? /changed during shelve.*m\.txt/i : /rename failed/);
    assert.equal(attempts, scenario === '改檔' ? 2 : scenario === '持續占用' ? 6 : 1);
    assert.equal(read('m.txt'), scenario === '改檔' ? edited : before);
    assert.equal(git('ls-files', '-s'), index);
    assert.deepEqual((await fsp.readdir(repo.root)).filter((p) => p.startsWith('.branchloft-')), []);
    assert.deepEqual(await repo.listShelves(), []);
  });
}

test('部分段落移除後讀不到檔案：保留擱置', async () => {
  const { repo, dir, first } = await twoHunks();
  const target = path.join(repo.root, 'm.txt');
  const rename = fsp.rename;
  const write = mock.method(fsp, 'rename', async (from: string, to: string) => {
    await rename(from, to);
    if (to === target) unlinkSync(target);
  });
  try {
    await assert.rejects(repo.shelve('p1', 'x', [], false, [{ path: 'm.txt', patch: first }]), ShelfKeptError);
  } finally {
    write.mock.restore();
  }
  assert.ok(!existsSync(path.join(dir, 'm.txt')));
  assert.deepEqual((await repo.listShelves()).map((s) => s.id), ['p1']);
});

test('刪到其他程式的 stash 又放不回清單：失敗並附上救回的指令', async () => {
  const { repo, git, read } = await setup();
  let mine = '';
  hookRun(repo, async (args, run) => {
    if (args[0] === 'stash' && args[1] === 'store') throw new Error('模擬失敗');
    if (args[0] === 'stash' && args[1] === 'drop' && !mine) {
      git('stash', 'push', '-q', '-m', 'mine', '--', 'keep.txt');
      mine = git('rev-parse', 'stash@{0}');
    }
    return run();
  });
  await assert.rejects(repo.shelve('s1', 'x', ['new.txt']), (e: Error) => e.message.includes(`git stash store ${mine}`));
  assert.equal(read('new.txt'), 'n\n');
});

test('擱置的 id 已存在：不覆寫原本那筆，變更放回工作區', async () => {
  const { repo, read } = await setup();
  await repo.shelve('s1', 'x', ['a.txt']);
  const [before] = await repo.listShelves();
  await assert.rejects(repo.shelve('s1', 'y', ['new.txt']));
  assert.equal(read('new.txt'), 'n\n');
  assert.deepEqual(await repo.listShelves(), [before]);
});

test('由不同路徑或 worktree 開啟同一個 repo：共用同一個佇列', async () => {
  const { repo, git, dir } = await setup();
  git('worktree', 'add', '-q', `${dir}-wt`, '-b', 'wt');
  symlinkSync(dir, `${dir}-link`, 'junction');
  const others = await Promise.all([`${dir}-wt`, `${dir}-link`].map((d) => GitRepository.open('git', d)));
  assert.ok(repo.sharedKey);
  assert.deepEqual(others.map((o) => o?.sharedKey), [repo.sharedKey, repo.sharedKey]);
});

test('刪除多筆 stash：之後新增的保留', async () => {
  const { repo, git, dir } = await setup();
  await repo.stashPush('one', true);
  const listed = await repo.listStashes();
  writeFileSync(path.join(dir, 'a.txt'), 'later\n');
  git('stash', 'push', '-q', '-m', 'later');
  await repo.stashDropAll(listed.map((s) => s.hash));
  assert.deepEqual((await repo.listStashes()).map((s) => s.message), ['On main: later']);
});

/** 已追蹤的 a.txt 與新增的 add.txt 都先暫存一版（B），再改成另一版（C） */
async function stagedThenEdited() {
  const r = await setup();
  for (const f of ['a.txt', 'add.txt']) {
    writeFileSync(path.join(r.dir, f), 'B\n');
    r.git('add', f);
    writeFileSync(path.join(r.dir, f), 'C\n');
  }
  const versions = () => ['a.txt', 'add.txt'].map((f) => [r.read(f).trim(), r.git('show', `:${f}`)]);
  return { ...r, versions };
}

test('擱置失敗時：暫存的版本也放回暫存區，不留下擱置', async () => {
  const { repo, versions } = await stagedThenEdited();
  failWhen(repo, isRewrite);
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'add.txt']), /模擬失敗/);
  assert.deepEqual(versions(), [['C', 'B'], ['C', 'B']]);
  assert.deepEqual(await repo.listShelves(), []);
});

test('擱置失敗、暫存的版本放不回去：保留擱置', async () => {
  const { repo, git } = await stagedThenEdited();
  failWhen(repo, isRewrite);
  // 還原期間暫存區被其他程式改成別的內容
  const target = repo as unknown as { indexEntries: () => Promise<Map<string, string>> };
  target.indexEntries = async () => new Map([['a.txt', '100644 other'], ['add.txt', '100644 other']]);
  await assert.rejects(repo.shelve('s1', 'x', ['a.txt', 'add.txt']), (e) => e instanceof ShelfKeptError && /staged version of a\.txt, add\.txt/.test(String(e.restoreError)));
  const [shelf] = await repo.listShelves();
  assert.equal(git('show', `${shelf.hash}^2:a.txt`), 'B');
});

test('只有暫存區有變更的檔案：列在擱置中，可以取回', async () => {
  const { repo, git, read, dir } = await setup();
  writeFileSync(path.join(dir, 'b.txt'), 'staged\n');
  git('add', 'b.txt');
  writeFileSync(path.join(dir, 'b.txt'), 'b1\n');
  await repo.shelve('s1', 'x', ['a.txt', 'b.txt']);
  assert.equal(git('show', ':b.txt'), 'b1');
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getShelfFiles(shelf)).map((f) => [f.status, f.path, f.stagedOnly]), [['M', 'a.txt', undefined], ['M', 'b.txt', true]]);
  await repo.unshelve(shelf, ['b.txt']);
  assert.deepEqual(await repo.restoreStaged(shelf, ['b.txt']), []);
  assert.deepEqual([read('b.txt'), git('show', ':b.txt')], ['b1\n', 'staged']);
  assert.equal(await repo.removeFromShelf('s1', ['b.txt']), 'kept');
  assert.deepEqual((await repo.getShelfFiles((await repo.listShelves())[0])).map((f) => f.path), ['a.txt']);
});

test('只擱置暫存區有變更、工作區與 HEAD 相同的檔案：成功，其他檔案的暫存狀態不變', async () => {
  const { repo, git, read, dir } = await setup();
  git('add', 'keep.txt');
  writeFileSync(path.join(dir, 'b.txt'), 'staged\n');
  git('add', 'b.txt');
  writeFileSync(path.join(dir, 'b.txt'), 'b1\n');
  await repo.shelve('s1', 'x', ['b.txt']);
  assert.deepEqual([read('b.txt'), git('show', ':b.txt'), git('show', ':keep.txt'), git('stash', 'list')], ['b1\n', 'b1', 'k2', '']);
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getShelfFiles(shelf)).map((f) => [f.path, f.stagedOnly]), [['b.txt', true]]);
  assert.equal(git('show', `${shelf.hash}^2:b.txt`), 'staged');

  // 保留變更：暫存的版本也留著
  await repo.restoreShelf(shelf.hash);
  await repo.shelve('s2', 'x', ['b.txt'], true);
  assert.deepEqual([read('b.txt'), git('show', ':b.txt'), git('show', ':keep.txt')], ['b1\n', 'staged', 'k2']);
});

test('沒選的檔案也有暫存的版本：保留變更、撤銷擱置時都不會動到它', async () => {
  const { repo, git, read, dir } = await setup();
  for (const f of ['b.txt', 'keep.txt']) {
    writeFileSync(path.join(dir, f), 'staged\n');
    git('add', f);
    writeFileSync(path.join(dir, f), 'working\n');
  }
  const state = () => ['b.txt', 'keep.txt'].map((f) => [read(f), git('show', `:${f}`)]);
  const all = [['working\n', 'staged'], ['working\n', 'staged']];
  await repo.shelve('s1', 'x', ['b.txt'], true);
  assert.deepEqual(state(), all);
  const hash = await repo.shelve('s2', 'x', ['b.txt']);
  assert.deepEqual(state(), [['b1\n', 'b1'], all[1]]);
  await repo.restoreShelf(hash!);
  assert.deepEqual(state(), all);
});

test('取消儲藏並還原暫存狀態：不論成功或失敗，儲藏之後才暫存的檔案維持原樣', async () => {
  const { repo, git, read, dir } = await setup();
  const stage = (f: string) => {
    writeFileSync(path.join(dir, f), 'staged\n');
    git('add', f);
    writeFileSync(path.join(dir, f), 'working\n');
  };
  stage('b.txt');
  git('stash', 'push', '-q', '--', 'b.txt');
  stage('keep.txt');
  const ok = await repo.stashApply(git('rev-parse', 'stash@{0}'), { index: true }).then(
    () => true,
    () => false,
  );
  assert.deepEqual([read('keep.txt'), git('show', ':keep.txt')], ['working\n', 'staged']);
  assert.deepEqual([read('b.txt'), git('show', ':b.txt')], ok ? ['working\n', 'staged'] : ['b1\n', 'b1']);
});

test('還原暫存的版本期間，使用者暫存了其他內容：不覆寫', async () => {
  const { repo, git, dir } = await setup();
  for (const f of ['a.txt', 'b.txt']) {
    writeFileSync(path.join(dir, f), 'staged\n');
    git('add', f);
    writeFileSync(path.join(dir, f), 'working\n');
  }
  await repo.shelve('s1', 'x', ['a.txt', 'b.txt']);
  // b.txt 的 HEAD 已不同，要逐檔合併；這段時間使用者暫存了 a.txt
  writeFileSync(path.join(dir, 'b.txt'), 'later\n');
  git('commit', '-q', '-m', 'later', '--', 'b.txt');
  const target = repo as unknown as { stagePatch: (c: string, p: string) => Promise<boolean> };
  target.stagePatch = async () => {
    writeFileSync(path.join(dir, 'a.txt'), 'mine\n');
    git('add', 'a.txt');
    return false;
  };
  const [shelf] = await repo.listShelves();
  assert.deepEqual(await repo.restoreStaged(shelf, ['b.txt', 'a.txt']), ['b.txt']);
  assert.equal(git('show', ':a.txt'), 'mine');
});

test('匯出：只有暫存的版本有變更的檔案也在 patch 中', async () => {
  const { repo, git, dir } = await setup();
  writeFileSync(path.join(dir, 'b.txt'), 'staged\n');
  git('add', 'b.txt');
  writeFileSync(path.join(dir, 'b.txt'), 'b1\n');
  await repo.shelve('s1', 'x', ['a.txt', 'b.txt']);
  const patch = await repo.shelfPatch((await repo.listShelves())[0]);
  await repo.importShelf('s2', 'y', [patch]);
  const copy = (await repo.listShelves()).find((s) => s.id === 's2')!;
  assert.deepEqual([git('show', `${copy.hash}:a.txt`), git('show', `${copy.hash}:b.txt`)], ['a2', 'staged']);
});

/** 兩段相同的內容相隔 12 行；工作區在最前面加了 12 行，兩段各改成 changes 的內容。回傳各段落與只選一段的 patch */
async function shiftedTwins(changes: [string, string]) {
  const r = await setup();
  const block = (v: string) => ['one', 'two', 'three', v, 'four', 'five', 'six'];
  const text = (first: string, second: string, top = 0) =>
    [...Array.from({ length: top }, (_, i) => `new ${i}`), ...Array.from({ length: 20 }, (_, i) => `head ${i}`), ...block(first), ...Array.from({ length: 5 }, (_, i) => `gap ${i}`), ...block(second), 'tail', ''].join('\n');
  writeFileSync(path.join(r.dir, 'm.txt'), text('value', 'value'));
  r.git('add', 'm.txt');
  r.git('commit', '-q', '-m', 'twins');
  writeFileSync(path.join(r.dir, 'm.txt'), text(...changes, 12));
  const d = parseFileDiff((await r.repo.rawFileDiff('m.txt')).toString('latin1'));
  const patch = (i: number) => ({ path: 'm.txt', patch: Buffer.from(buildPatch(d.header, d.hunks, new Set([i]))!, 'latin1') });
  return { ...r, text, patch, hunks: d.hunks.length };
}

for (const config of ['', 'change']) for (const late of [false, true]) {
  test('重複段落在擱置期間改了空白，不能改寫未選的段落 ' + [config, late], async () => {
    const { repo, dir, git, patch, read } = await shiftedTwins(['new value', 'new value']);
    if (config) git('config', 'apply.ignoreWhitespace', config);
    const edited = read('m.txt').replace('new value', 'new  value');
    const edit = () => writeFileSync(path.join(dir, 'm.txt'), edited);
    if (late) {
      hookRun(repo, async (args, run) => {
        const result = await run();
        if (isSave(args)) edit();
        return result;
      });
    } else {
      const lock = path.join(dir, '.git/index.lock');
      writeFileSync(lock, '', { flag: 'wx' });
      setTimeout(() => { edit(); unlinkSync(lock); }, 100);
    }
    await assert.rejects(repo.shelve('twins', 'test', [], false, [patch(1)]), /changed during shelve.*m\.txt/i);
    assert.equal(read('m.txt'), edited);
    assert.deepEqual(await repo.listShelves(), []);
  });
}

test('跨 repo 部分擱置遇到重複段落過期，還原第一個 repo 並保留第二個 repo 的新內容', async () => {
  const a = await twoHunks();
  const b = await shiftedTwins(['new value', 'new value']);
  const before = a.read('m.txt');
  a.git('add', 'a.txt');
  const index = a.git('ls-files', '-s');
  const edited = b.read('m.txt').replace('new value', 'new  value');
  hookRun(b.repo, async (args, run) => {
    const result = await run();
    if (isSave(args)) writeFileSync(path.join(b.dir, 'm.txt'), edited);
    return result;
  });
  await assert.rejects(shelveAcross([
    { repo: a.repo, paths: ['a.txt'], partials: [{ path: 'm.txt', patch: a.first }] },
    { repo: b.repo, paths: [], partials: [b.patch(1)] },
  ], 'both'), (e: ShelveError) => e.root === b.repo.root && !e.rollbackErrors.length);
  assert.equal(a.read('m.txt'), before);
  assert.equal(a.read('a.txt'), 'a2\n');
  assert.equal(a.git('ls-files', '-s'), index);
  assert.equal(b.read('m.txt'), edited);
  assert.deepEqual(await a.repo.listShelves(), []);
  assert.deepEqual(await b.repo.listShelves(), []);
});

test('部分擱置保留段落外的混合換行，即使 Git 自動轉換 CRLF', async () => {
  const { repo, dir, git, patch, read } = await shiftedTwins(['first', 'second']);
  git('config', 'core.autocrlf', 'true');
  const work = read('m.txt').replaceAll('\n', '\r\n').replace('second\r\n', 'second\n');
  writeFileSync(path.join(dir, 'm.txt'), work);
  await repo.shelve('part', 'test', [], false, [patch(1)]);
  assert.equal(read('m.txt'), work.replace('first', 'value'));
});

test('部分擱置以最新行號移除多段，保留 CRLF、非 UTF-8 與檔尾', async () => {
  const { repo, dir, git } = await setup();
  const file = path.join(dir, 'many');
  const content = (top: string, first: string, last: string) => Buffer.from(top + Array.from({ length: 36 }, (_, i) =>
    i === 10 ? first : i === 35 ? last : 'line ' + i + '\xa4\xa4').join('\r\n'), 'latin1');
  writeFileSync(file, content('', 'a', 'b'));
  git('add', 'many');
  git('commit', '-qm', 'base');
  git('config', 'apply.ignoreWhitespace', 'no');
  writeFileSync(file, content('', 'A', 'B'));
  const diff = parseFileDiff((await repo.rawFileDiff('many')).toString('latin1'));
  const patch = Buffer.from(buildPatch(diff.header, diff.hunks, new Set([0, 1]))!, 'latin1');
  writeFileSync(file, content('top\r\n', 'A', 'B'));
  await repo.shelve('part', 'test', [], false, [{ path: 'many', patch }]);
  assert.deepEqual(readFileSync(file), content('top\r\n', 'a', 'b'));
});

test('只提交或擱置一段，前面沒選的段落增加了行數：不會落到另一段相同的內容', async () => {
  const one = await shiftedTwins(['changed', 'value']);
  assert.equal(one.hunks, 2);
  await one.repo.shelve('s1', 'x', [], true, [one.patch(1)]);
  assert.equal(`${one.git('show', `${(await one.repo.listShelves())[0].hash}:m.txt`)}\n`, one.text('changed', 'value'));
  await one.repo.commitSelected({ full: [], patches: [one.patch(1)], message: 'part' });
  assert.equal(`${one.git('show', 'HEAD:m.txt')}\n`, one.text('changed', 'value'));

  const two = await shiftedTwins(['changed', 'changed']);
  assert.equal(two.hunks, 3);
  await two.repo.shelve('s1', 'x', [], false, [two.patch(2)]);
  assert.equal(two.read('m.txt'), two.text('changed', 'value', 12));
});

async function modeChange(from: number, to: number) {
  const r = await twoHunks(from, to);
  const file = path.join(r.dir, 'm.txt');
  const patch = r.first;
  return { ...r, file, partials: [{ path: 'm.txt', patch }], mode: async () => (await fsp.stat(file)).mode & 0o777 };
}

const posix = { skip: process.platform === 'win32' };
for (const [from, to] of [[0o755, 0o644], [0o644, 0o755]]) {
  test('段落權限只移到擱置 ' + from.toString(8), posix, async () => {
    const { repo, git, partials, read, mode } = await modeChange(from, to);
    const hash = await repo.shelve('s', 'mode', [], false, partials);
    assert.equal(git('ls-tree', hash!, 'm.txt').slice(0, 6), '100' + to.toString(8));
    assert.equal(await mode(), from);
    assert.match(read('m.txt'), /line 18 CHANGED/);
    assert.equal(git('diff', '--summary', 'HEAD', '--', 'm.txt'), '');
  });
}

for (const when of ['選取後', '建立擱置後']) {
  test('段落權限在' + when + '另改時不覆寫', posix, async () => {
    const { repo, file, partials, mode, read } = await modeChange(0o644, 0o755);
    if (when === '選取後') chmodSync(file, 0o644);
    else hookRun(repo, async (args, run) => {
      const result = await run();
      if (isSave(args)) chmodSync(file, 0o644);
      return result;
    });
    await assert.rejects(repo.shelve('s', 'mode', [], false, partials), /File changed/);
    assert.equal(await mode(), 0o644);
    assert.match(read('m.txt'), /line 2 CHANGED/);
    assert.deepEqual(await repo.listShelves(), []);
  });
}

for (const external of [false, true]) {
  test('段落權限跨 repo 撤銷，另改權限 ' + external, posix, async () => {
    const { repo, file, mode, partials, read } = await modeChange(0o644, 0o755);
    const b = await setup();
    let during: number | undefined;
    hookRun(b.repo, async (args, run) => {
      if (!isSave(args)) return run();
      during = await mode();
      if (external) chmodSync(file, 0o700);
      throw new Error('fail');
    });
    await assert.rejects(shelveAcross([{ repo, paths: [], partials }, { repo: b.repo, paths: ['a.txt'] }], 'mode'), ShelveError);
    assert.equal(during, 0o644);
    assert.equal(await mode(), external ? 0o700 : 0o755);
    assert.equal(read('m.txt').includes('line 2 CHANGED'), !external);
    assert.equal((await repo.listShelves()).length, external ? 1 : 0);
  });
}

test('段落權限在第二檔失敗後還原', posix, async () => {
  const { dir, read, shelve } = await secondPartialFails(false, true);
  await assert.rejects(shelve());
  assert.equal((await fsp.stat(path.join(dir, 'm.txt'))).mode & 0o777, 0o755);
  assert.match(read('m.txt'), /line 2 CHANGED/);
});

test('段落權限未由 Git 追蹤時保留工作檔權限', async () => {
  const { git, repo, dir, first, read } = await twoHunks();
  git('config', 'core.filemode', 'false');
  const file = path.join(dir, 'm.txt');
  if (process.platform !== 'win32') chmodSync(file, 0o750);
  const mode = (await fsp.stat(file)).mode;
  await repo.shelve('s', 'mode', [], false, [{ path: 'm.txt', patch: first }]);
  assert.equal((await fsp.stat(file)).mode, mode);
  assert.doesNotMatch(read('m.txt'), /line 2 CHANGED/);
});
