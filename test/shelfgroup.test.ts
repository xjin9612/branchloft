// Shelf 的跨 repo 協調（兩個真實 git repo）：一起擱置、清單合併、中途失敗還原、逐 repo 取回與結果
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { GitRepository } from '../src/git/repository';
import { GitError } from '../src/git/gitRunner';
import { setBundleProvider } from '../src/messages';
import { dropShelfGroup, importAcross, listShelfGroups, renameShelfGroup, shelveAcross, ShelveError, unshelveAcross, type ShelfGroup } from '../src/shelf';
import { makeRepo } from './helpers';

/** 兩個 repo，各有一個修改、一個未追蹤檔案與一個沒有變更的檔案 */
async function setup() {
  const make = async (name: string) => {
    const r = makeRepo();
    r.commit('init', { 'x.txt': `${name}1\n`, 'same.txt': 'same\n' });
    writeFileSync(path.join(r.dir, 'x.txt'), `${name}2\n`);
    writeFileSync(path.join(r.dir, 'new.txt'), `${name}-new\n`);
    const repo = (await GitRepository.open('git', r.dir))!;
    const read = (f: string) => (existsSync(path.join(r.dir, f)) ? readFileSync(path.join(r.dir, f), 'utf8') : undefined);
    return { ...r, repo, read };
  };
  const a = await make('a');
  const b = await make('b');
  const repoOf = (root: string) => [a.repo, b.repo].find((r) => r.root === root);
  return { a, b, repoOf, repos: [a.repo, b.repo] };
}

test('跨 repo 擱置前用繁中指出 add -N 路徑，保留 Git 原始訊息', async (t) => {
  const { a, b, repos } = await setup();
  const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
  setBundleProvider(() => bundle);
  t.after(() => setBundleProvider(() => undefined));
  const file = '中文 {0} $&.txt';
  writeFileSync(path.join(b.dir, file), 'later');
  b.git('add', '-N', '--', file);
  const first = t.mock.method(a.repo, 'shelve');
  await assert.rejects(shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: [file] }], 'test'),
    (e: ShelveError) => e.message.includes(file) && /請先.*git add.*git restore --staged/.test(e.message));
  assert.equal(first.mock.callCount(), 0);
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }], 'test');
  const [group] = await listShelfGroups(repos);
  const [missing] = await unshelveAcross(group, () => undefined, { paths: new Map([[a.repo.root, ['x.txt']]]), remove: false });
  assert.equal(missing.error, '找不到儲存庫。');
  await assert.rejects(a.repo.getDetails('0'.repeat(40)), (e: GitError) => !!e.stderr && e.message === e.stderr.trim());
});

/** 每個 repo 的全部檔案（rename 含原路徑） */
async function allPaths(group: ShelfGroup, repoOf: (root: string) => GitRepository | undefined, roots?: string[]): Promise<Map<string, string[]>> {
  const m = new Map<string, string[]>();
  for (const e of group.entries) {
    if (roots && !roots.includes(e.root)) continue;
    const files = await repoOf(e.root)!.getStashFiles(e.shelf);
    m.set(e.root, files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])));
  }
  return m;
}

test('跨兩個 repo 一起擱置：清單合併成一筆；整筆取回後兩邊都恢復並移除', async () => {
  const { a, b, repoOf, repos } = await setup();
  const { id, roots } = await shelveAcross(
    [
      { repo: a.repo, paths: ['x.txt', 'new.txt'] },
      { repo: b.repo, paths: ['x.txt', 'new.txt'] },
    ],
    '功能 X',
  );
  assert.deepEqual(roots, [a.repo.root, b.repo.root]);
  assert.equal(a.read('x.txt'), 'a1\n');
  assert.equal(b.read('new.txt'), undefined);

  const [group, ...rest] = await listShelfGroups(repos);
  assert.equal(rest.length, 0);
  assert.equal(group.id, id);
  assert.equal(group.name, '功能 X');
  assert.deepEqual(group.entries.map((e) => e.root), [a.repo.root, b.repo.root]);

  const outcomes = await unshelveAcross(group, repoOf, { paths: await allPaths(group, repoOf), remove: true });
  assert.deepEqual(outcomes.map((o) => [o.ok, o.removed]), [[true, 'dropped'], [true, 'dropped']]);
  assert.equal(a.read('x.txt'), 'a2\n');
  assert.equal(b.read('new.txt'), 'b-new\n');
  assert.deepEqual(await listShelfGroups(repos), []);
});

test('沒有變更可擱置的 repo 不列入；全部都沒有時 roots 為空', async () => {
  const { a, b, repos } = await setup();
  const r1 = await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: ['same.txt'] }], 'x');
  assert.deepEqual(r1.roots, [a.repo.root]);
  const r2 = await shelveAcross([{ repo: b.repo, paths: ['same.txt'] }], 'y');
  assert.deepEqual(r2.roots, []);
  assert.equal((await listShelfGroups(repos)).length, 1);
});

test('中途失敗：已擱置的 repo 還原、刪除 ref，丟出 ShelveError（指出失敗的 repo）', async () => {
  const { a, b, repos } = await setup();
  await assert.rejects(
    shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }, { repo: b.repo, paths: ['../escape.txt'] }], 'x'),
    (e: unknown) => e instanceof ShelveError && e.root === b.repo.root && e.rollbackErrors.length === 0,
  );
  assert.equal(a.read('x.txt'), 'a2\n', 'a 的變更還原');
  assert.equal(a.read('new.txt'), 'a-new\n');
  assert.deepEqual(await listShelfGroups(repos), []);
});

test('工作區放不回去的 repo：列在 rollbackErrors，變更留在擱置', async () => {
  const { a, repos } = await setup();
  const target = a.repo as unknown as { run: (args: string[]) => Promise<string> };
  const run = target.run.bind(a.repo);
  target.run = (args) => (args[0] === 'stash' && args[1] === 'apply' ? Promise.reject(new Error('模擬失敗')) : run(args));
  await assert.rejects(
    shelveAcross([{ repo: a.repo, paths: ['x.txt'] }], 'x', { keepChanges: true }),
    (e: unknown) => e instanceof ShelveError && e.rollbackErrors.length === 1 && e.rollbackErrors[0].root === a.repo.root,
  );
  assert.equal((await listShelfGroups(repos)).length, 1);
});

test('keepChanges：中途失敗時只刪除 ref，工作區本來就沒動', async () => {
  const { a, b, repos } = await setup();
  await assert.rejects(shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: ['../escape.txt'] }], 'x', { keepChanges: true }), ShelveError);
  assert.equal(a.read('x.txt'), 'a2\n');
  assert.deepEqual(await listShelfGroups(repos), []);
});

test('取回時某個 repo 衝突：其他 repo 照常；衝突的檔案已套用（留下標記）並從擱置移除，未追蹤檔案也還原', async () => {
  const { a, b, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: ['x.txt', 'new.txt'] }], 'x');
  // b 提交了與 shelf 衝突的內容
  writeFileSync(path.join(b.dir, 'x.txt'), 'b3\n');
  b.git('commit', '-q', '-am', 'change x');
  const [group] = await listShelfGroups(repos);
  const outcomes = await unshelveAcross(group, repoOf, { paths: await allPaths(group, repoOf), remove: true });
  assert.deepEqual([outcomes[0].ok, outcomes[0].removed], [true, 'dropped']);
  assert.deepEqual([outcomes[1].ok, outcomes[1].conflict, outcomes[1].removed], [false, true, 'dropped']);
  assert.match(b.read('x.txt') ?? '', /^<<<<<<< /m);
  assert.equal(b.read('new.txt'), 'b-new\n', '衝突時未追蹤檔案仍還原');
  assert.deepEqual(await listShelfGroups(repos), []);
  // 衝突畫面標示擱置的名稱
  assert.equal((await b.repo.conflictLabels()).theirs, 'x');
});

test('取回失敗（工作區有同一檔案的修改、沒有套用任何東西）：不從擱置移除', async () => {
  const { a, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }], 'x');
  writeFileSync(path.join(a.dir, 'x.txt'), 'local\n');
  const [group] = await listShelfGroups(repos);
  const [o] = await unshelveAcross(group, repoOf, { paths: await allPaths(group, repoOf), remove: true });
  assert.deepEqual([o.ok, o.conflict, o.removed], [false, undefined, undefined]);
  assert.equal(a.read('x.txt'), 'local\n');
  assert.equal(a.read('new.txt'), undefined, '沒有套用一半');
  assert.equal((await listShelfGroups(repos)).length, 1);
});

test('只取回部分檔案：取回的從擱置移除、其餘保留；不移除時全部保留；已存在的未追蹤檔案可覆蓋', async () => {
  const { a, b, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }, { repo: b.repo, paths: ['x.txt'] }], 'x');
  let [group] = await listShelfGroups(repos);
  const partial = await unshelveAcross(group, repoOf, { paths: new Map([[a.repo.root, ['new.txt']]]), remove: true });
  assert.deepEqual(partial.map((o) => [o.root, o.ok, o.removed]), [[a.repo.root, true, 'kept']]);
  assert.equal(a.read('new.txt'), 'a-new\n');
  assert.equal(a.read('x.txt'), 'a1\n');
  assert.equal(b.read('x.txt'), 'b1\n', '沒選的 repo 不動');
  [group] = await listShelfGroups(repos);
  const aFiles = await a.repo.getStashFiles(group.entries[0].shelf);
  assert.deepEqual(aFiles.map((f) => f.path), ['x.txt'], 'a 的擱置只剩 x.txt');

  const kept = await unshelveAcross(group, repoOf, { paths: await allPaths(group, repoOf, [b.repo.root]), remove: false });
  assert.deepEqual(kept.map((o) => [o.ok, o.removed]), [[true, undefined]]);
  assert.equal(b.read('x.txt'), 'b2\n');
  assert.equal((await listShelfGroups(repos))[0].entries.length, 2);

  // 再次擱置 a 的未追蹤檔案，工作區又建立同名檔案：預設中止，overwrite 時覆蓋
  await shelveAcross([{ repo: a.repo, paths: ['new.txt'] }], 'y');
  writeFileSync(path.join(a.dir, 'new.txt'), 'mine\n');
  const y = (await listShelfGroups(repos)).find((g) => g.name === 'y')!;
  const [refused] = await unshelveAcross(y, repoOf, { paths: new Map([[a.repo.root, ['new.txt']]]), remove: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /Already exists/);
  const [over] = await unshelveAcross(y, repoOf, { paths: new Map([[a.repo.root, ['new.txt']]]), remove: true, overwrite: new Map([[a.repo.root, ['new.txt']]]) });
  assert.deepEqual([over.ok, over.removed], [true, 'dropped']);
  assert.equal(a.read('new.txt'), 'a-new\n');
});

test('改名與刪除套用到每個 repo', async () => {
  const { a, b, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: ['x.txt'] }], '舊名');
  let [group] = await listShelfGroups(repos);
  await renameShelfGroup(group, '新名', repoOf);
  [group] = await listShelfGroups(repos);
  assert.equal(group.name, '新名');
  assert.deepEqual(await Promise.all(repos.map(async (r) => (await r.listShelves())[0].name)), ['新名', '新名']);
  await dropShelfGroup(group, repoOf, [a.repo.root]);
  assert.deepEqual((await listShelfGroups(repos))[0].entries.map((e) => e.root), [b.repo.root]);
  await dropShelfGroup(group, repoOf);
  assert.deepEqual(await listShelfGroups(repos), []);
});

/** 等檔案出現；op 先失敗時丟出它的錯誤 */
async function appears(read: () => string | undefined, op: Promise<unknown>): Promise<void> {
  let failed: unknown;
  op.catch((e) => (failed = e));
  for (const end = Date.now() + 10000; read() === undefined; ) {
    if (failed) throw failed;
    if (Date.now() > end) throw new Error('等待逾時');
    await new Promise((r) => setTimeout(r, 5));
  }
}
/** 執行 git 前先等 gate（match 符合的指令） */
function holdRun(repo: GitRepository, match: (args: string[]) => boolean, gate: Promise<unknown>): void {
  const target = repo as unknown as { run: (args: string[]) => Promise<string> };
  const run = target.run.bind(repo);
  target.run = async (args) => {
    if (match(args)) await gate;
    return run(args);
  };
}

test('取回進行中讀取清單：等所有 repo 都取回並從擱置移除後才回傳', async () => {
  const { a, b, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }, { repo: b.repo, paths: ['new.txt'] }], 'x');
  const [group] = await listShelfGroups(repos);
  let release = () => {};
  // 停在 a 已還原檔案、還沒從擱置移除的時候
  holdRun(a.repo, (args) => args[0] === 'rev-parse' && args[1] === '--verify', new Promise<void>((r) => (release = r)));
  const done = unshelveAcross(group, repoOf, { paths: new Map(repos.map((r) => [r.root, ['new.txt']])), remove: true });
  await appears(() => a.read('new.txt'), done);
  const during = listShelfGroups(repos);
  assert.equal(await Promise.race([during, new Promise((r) => setTimeout(() => r('等待中'), 200))]), '等待中');
  release();
  const [after, ...rest] = await during;
  assert.equal(rest.length, 0);
  assert.deepEqual(after.entries.map((e) => e.root), [a.repo.root]);
  assert.deepEqual((await a.repo.getStashFiles(after.entries[0].shelf)).map((f) => f.path), ['x.txt']);
  await done;
});

test('同一個 repo 的兩個 worktree 一起擱置或匯入：各自成為一筆，不互相覆寫', async () => {
  const { a } = await setup();
  a.git('worktree', 'add', '-q', `${a.dir}-wt`, '-b', 'wt');
  const wt = (await GitRepository.open('git', `${a.dir}-wt`))!;
  writeFileSync(path.join(wt.root, 'wt.txt'), 'wt\n');
  const files = async () => (await Promise.all((await a.repo.listShelves()).map((s) => a.repo.getStashFiles(s)))).flat().map((f) => f.path).sort();
  a.git('-C', wt.root, 'checkout', '-q', '--detach');
  const { roots } = await shelveAcross([{ repo: a.repo, paths: ['new.txt'] }, { repo: wt, paths: ['wt.txt'] }], 'x');
  assert.deepEqual(roots, [a.repo.root, wt.root]);
  assert.deepEqual(await files(), ['new.txt', 'wt.txt']);
  // 每筆只歸給擱置時所在的 worktree，不會兩邊都取回
  for (const order of [[wt, a.repo], [a.repo, wt]]) {
    const groups = await listShelfGroups(order);
    const owners = await Promise.all(groups.map(async (g) => [(await a.repo.getStashFiles(g.entries[0].shelf))[0].path, ...g.entries.map((e) => e.root)]));
    assert.deepEqual(owners.sort(), [['new.txt', a.repo.root], ['wt.txt', wt.root]]);
  }

  const patches = await Promise.all((await a.repo.listShelves()).map((s) => a.repo.shelfPatch(s)));
  for (const s of await a.repo.listShelves()) await a.repo.dropShelf(s.id);
  await importAcross([{ repo: a.repo, patches: [patches[0]] }, { repo: wt, patches: [patches[1]] }], 'y');
  assert.deepEqual(await files(), ['new.txt', 'wt.txt']);
});

test('後面的 repo 擱置失敗：前面的 repo 連同暫存狀態還原', async () => {
  const { a, b } = await setup();
  writeFileSync(path.join(a.dir, 'x.txt'), 'staged\n');
  a.git('add', 'x.txt');
  writeFileSync(path.join(a.dir, 'x.txt'), 'working\n');
  await assert.rejects(shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: ['../escape.txt'] }], 'x'), ShelveError);
  assert.equal(a.read('x.txt'), 'working\n');
  assert.equal(a.git('show', ':x.txt'), 'staged');
});

test('只覆蓋指定的檔案：其他已存在的未追蹤檔案不覆蓋', async () => {
  const { a, repoOf, repos } = await setup();
  writeFileSync(path.join(a.dir, 'two.txt'), 'shelved\n');
  await shelveAcross([{ repo: a.repo, paths: ['new.txt', 'two.txt'] }], 'x');
  writeFileSync(path.join(a.dir, 'new.txt'), 'mine\n');
  writeFileSync(path.join(a.dir, 'two.txt'), 'mine\n');
  const [group] = await listShelfGroups(repos);
  const [o] = await unshelveAcross(group, repoOf, { paths: await allPaths(group, repoOf), remove: true, overwrite: new Map([[a.repo.root, ['new.txt']]]) });
  assert.equal(o.ok, false);
  assert.match(o.error ?? '', /Already exists, not restored: two\.txt/);
  assert.deepEqual([a.read('new.txt'), a.read('two.txt')], ['mine\n', 'mine\n']);
});

test('工作區本來就有未解決的衝突：取回失敗不算有衝突，擱置保留', async () => {
  const { a, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }], 'x');
  a.git('checkout', '-q', '-b', 'side');
  a.commit('side', { 'same.txt': 'side\n' });
  a.git('checkout', '-q', 'main');
  a.commit('main', { 'same.txt': 'main\n' });
  assert.throws(() => a.git('merge', 'side'));
  writeFileSync(path.join(a.dir, 'x.txt'), 'local\n');
  // 讀取衝突清單暫時失敗時，也不能把原本的衝突當成這次產生的
  let failures = 1;
  const target = a.repo as unknown as { unmergedPaths: (env?: Record<string, string>) => Promise<string[]> };
  const unmergedPaths = target.unmergedPaths.bind(a.repo);
  target.unmergedPaths = (env) => (failures-- > 0 ? Promise.reject(new Error('模擬失敗')) : unmergedPaths(env));
  const [group] = await listShelfGroups(repos);
  for (let i = 0; i < 2; i++) {
    const [o] = await unshelveAcross(group, repoOf, { paths: new Map([[a.repo.root, ['x.txt']]]), remove: true });
    assert.deepEqual([o.ok, o.conflict, o.removed], [false, undefined, undefined]);
  }
  assert.equal(a.read('x.txt'), 'local\n');
  assert.equal((await listShelfGroups(repos)).length, 1);
});

/** a 的 x.txt 暫存 staged、工作區改成 working 後擱置，回傳這筆擱置 */
async function shelveStaged(t: Awaited<ReturnType<typeof setup>>, staged: string, working: string): Promise<ShelfGroup> {
  writeFileSync(path.join(t.a.dir, 'x.txt'), staged);
  t.a.git('add', 'x.txt');
  writeFileSync(path.join(t.a.dir, 'x.txt'), working);
  await shelveAcross([{ repo: t.a.repo, paths: ['x.txt'] }], 'x');
  return (await listShelfGroups(t.repos))[0];
}
const unshelveX = async (t: Awaited<ReturnType<typeof setup>>, group: ShelfGroup) =>
  (await unshelveAcross(group, t.repoOf, { paths: new Map([[t.a.repo.root, ['x.txt']]]), remove: true }))[0];

test('取回時連同暫存的版本放回暫存區', async () => {
  const t = await setup();
  const o = await unshelveX(t, await shelveStaged(t, 'staged\n', 'working\n'));
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'dropped', undefined]);
  assert.equal(t.a.read('x.txt'), 'working\n');
  assert.equal(t.a.git('show', ':x.txt'), 'staged');
});

test('擱置後 HEAD 改了同一檔案的其他行：暫存的版本合併進新的內容', async () => {
  const t = await setup();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const text = (changes: Record<number, string>) => `${lines.map((l, i) => changes[i + 1] ?? l).join('\n')}\n`;
  t.a.commit('long', { 'x.txt': text({}) });
  const group = await shelveStaged(t, text({ 2: 'STAGED' }), text({ 2: 'WORKING' }));
  writeFileSync(path.join(t.a.dir, 'x.txt'), text({ 18: 'NEW' }));
  t.a.git('commit', '-q', '-m', 'later', '--', 'x.txt');
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed], [true, 'dropped']);
  assert.equal(t.a.read('x.txt'), text({ 2: 'WORKING', 18: 'NEW' }));
  assert.equal(`${t.a.git('show', ':x.txt')}\n`, text({ 2: 'STAGED', 18: 'NEW' }));
});

test('使用者已暫存同一檔案的其他內容：不覆寫，檔案留在擱置', async () => {
  const t = await setup();
  const group = await shelveStaged(t, 'staged\n', 'working\n');
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'mine\n');
  t.a.git('add', 'x.txt');
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'a1\n');
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'kept', ['x.txt']]);
  assert.equal(t.a.read('x.txt'), 'working\n');
  assert.equal(t.a.git('show', ':x.txt'), 'mine');
  const [left] = await listShelfGroups(t.repos);
  assert.equal(t.a.git('show', `${left.entries[0].shelf.hash}^2:x.txt`), 'staged');
  // 不從擱置移除時也要告知
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'a1\n');
  const [kept] = await unshelveAcross(left, t.repoOf, { paths: new Map([[t.a.repo.root, ['x.txt']]]), remove: false });
  assert.deepEqual([kept.ok, kept.removed, kept.stagedKept], [true, undefined, ['x.txt']]);
});

test('暫存的版本和工作區相同時，放不回暫存區也算已取回', async () => {
  const t = await setup();
  const group = await shelveStaged(t, 'same\n', 'same\n');
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'mine\n');
  t.a.git('add', 'x.txt');
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'a1\n');
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'dropped', undefined]);
  assert.equal(t.a.git('show', ':x.txt'), 'mine');
});

test('暫存的檔案和使用者另外暫存的檔案、資料夾同名：不取代使用者暫存的', async () => {
  const t = await setup();
  const { a } = t;
  const shelveDir = async (file: string) => {
    a.git('reset', '-q', '--hard');
    a.commit(`base ${file}`, { 'other.txt': `${file}\n` });
    mkdirSync(path.dirname(path.join(a.dir, file)), { recursive: true });
    writeFileSync(path.join(a.dir, file), 'staged\n');
    a.git('add', file);
    writeFileSync(path.join(a.dir, file), 'working\n');
    await shelveAcross([{ repo: a.repo, paths: [file] }], file);
    return (await listShelfGroups(t.repos)).find((g) => g.name === file)!;
  };
  const unshelve = async (group: ShelfGroup, file: string) => (await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, [file]]]), remove: true }))[0];

  const nested = await shelveDir('d1/a.txt');
  writeFileSync(path.join(a.dir, 'd1'), 'mine\n');
  a.git('add', 'd1');
  unlinkSync(path.join(a.dir, 'd1'));
  assert.deepEqual((await unshelve(nested, 'd1/a.txt')).stagedKept, ['d1/a.txt']);
  assert.equal(a.git('show', ':d1'), 'mine');

  const flat = await shelveDir('d2');
  mkdirSync(path.join(a.dir, 'd2'));
  writeFileSync(path.join(a.dir, 'd2/a.txt'), 'mine\n');
  a.git('add', 'd2/a.txt');
  rmSync(path.join(a.dir, 'd2'), { recursive: true });
  assert.deepEqual((await unshelve(flat, 'd2')).stagedKept, ['d2']);
  assert.equal(a.git('show', ':d2/a.txt'), 'mine');
});

for (const added of [false, true]) {
  for (const keepChanges of [false, true]) {
    test('只擱置子檔案不清除上層的暫存' + (added ? '新增' : '修改') + (keepChanges ? '（保留工作區）' : ''), async () => {
      const { a, b, repos } = await setup();
      const parent = added ? 'dir/added' : 'same.txt';
      const child = parent + '/sub/f';
      if (added) mkdirSync(path.join(b.dir, 'dir'));
      writeFileSync(path.join(b.dir, parent), 'staged only\n');
      b.git('add', parent);
      const index = b.git('ls-files', '-s');
      unlinkSync(path.join(b.dir, parent));
      mkdirSync(path.join(b.dir, parent, 'sub'), { recursive: true });
      writeFileSync(path.join(b.dir, child), 'child\n');

      await assert.rejects(
        shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: [child] }], 'x', { keepChanges }),
        (e: unknown) => e instanceof ShelveError && e.root === b.repo.root && e.message.endsWith(parent) && !e.rollbackErrors.length,
      );
      assert.equal(b.git('ls-files', '-s'), index);
      assert.equal(b.read(child), 'child\n');
      assert.equal(b.git('stash', 'list'), '');
      assert.equal(a.read('x.txt'), 'a2\n');
      assert.deepEqual(await listShelfGroups(repos), []);
    });
  }
}

test('查詢 stash 失敗又放不回工作區時，通知帶有 stash 訊息', async () => {
  const { a } = await setup();
  const target = a.repo as unknown as { run: (args: string[]) => Promise<string> };
  const run = target.run.bind(a.repo);
  let failList = true;
  target.run = async (args) => {
    if (args[0] === 'stash' && args[1] === 'list' && failList) {
      failList = false;
      throw new Error('list failed');
    }
    if (args[0] === 'stash' && args[1] === 'apply') throw new Error('apply failed');
    return run(args);
  };
  await assert.rejects(shelveAcross([{ repo: a.repo, paths: ['x.txt'] }], 'work', { id: 's1' }),
    (e) => e instanceof ShelveError && e.stashMessage === 'shelf:s1 work' && e.rollbackErrors[0].error === 'apply failed');
  assert.match(a.git('stash', 'list'), /shelf:s1 work/);
  assert.equal(a.git('show', 'stash:x.txt'), 'a2');
  assert.deepEqual(await a.repo.listShelves(), []);
});

const folder = 'dir/target';
const deleted = folder + '/sub/file.txt';

async function folderToFile(mode: '忽略上層' | '暫存刪除' | '未暫存刪除') {
  const t = await setup();
  const { b } = t;
  b.commit('folder', { [deleted]: 'child\n', '.gitignore': mode === '忽略上層' ? '/' + folder + '\n' : 'other.txt\n' });
  rmSync(path.join(b.dir, folder), { recursive: true });
  if (mode === '暫存刪除') b.git('add', '-u', '--', deleted);
  writeFileSync(path.join(b.dir, folder), 'replacement\n');
  return t;
}

for (const mode of ['未暫存刪除', '暫存刪除', '忽略上層'] as const) {
  for (const keepChanges of [false, true]) {
    test('資料夾換成檔案，單選子檔在第一個 repo 前拒絕：' + mode + (keepChanges ? '（保留工作區）' : ''), async () => {
      const { a, b, repos } = await folderToFile(mode);
      unlinkSync(path.join(b.dir, 'same.txt'));
      b.git('add', '-u', '--', 'same.txt');
      const paths = [deleted, 'same.txt'];
      const state = () => [a, b].map((r) => [
        r.git('ls-files', '-s'), r.git('status', '--porcelain=v2', '-uall'), r.git('stash', 'list'),
        ...['x.txt', 'same.txt', folder].map(r.read),
      ]);
      const before = state();
      const conflict = (e: Error) => e.message.includes(folder) && /select/i.test(e.message) && /move/i.test(e.message);
      await assert.rejects(b.repo.shelve('s', 'test', paths, keepChanges), conflict);
      assert.deepEqual(state(), before);
      let started = false;
      a.repo.shelve = async () => { started = true; return undefined; };
      await assert.rejects(
        shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths }], 'test', { keepChanges }),
        (e) => e instanceof ShelveError && e.root === b.repo.root && conflict(e) && !e.rollbackErrors.length,
      );
      assert.equal(started, false);
      assert.deepEqual(state(), before);
      assert.deepEqual(await listShelfGroups(repos), []);
    });
  }
}

for (const staged of [false, true]) {
  test('資料夾換成檔案，一次取回刪除與未追蹤檔' + (staged ? '（暫存刪除）' : ''), async () => {
    const { b, repos, repoOf } = await folderToFile(staged ? '暫存刪除' : '未暫存刪除');
    const state = () => [b.git('ls-files', '-s'), b.git('status', '--porcelain=v2', '-uall'), b.read(folder)];
    const before = state();
    await b.repo.shelve('s', 'test', [deleted, folder]);
    const [group] = await listShelfGroups(repos);
    const take = (paths: string[], overwrite = false) => unshelveAcross(group, repoOf, {
      paths: new Map([[b.repo.root, paths]]), untracked: new Map([[b.repo.root, [folder]]]),
      overwrite: overwrite ? new Map([[b.repo.root, [folder]]]) : undefined, remove: true,
    });
    const extra = folder + '/sub/other.txt';
    writeFileSync(path.join(b.dir, extra), 'mine\n');
    const index = b.git('ls-files', '-s');
    for (const overwrite of [false, true]) {
      assert.equal((await take([deleted], overwrite))[0].ok, false);
      assert.equal(b.read(extra), 'mine\n');
      assert.equal(b.read(deleted), 'child\n');
      assert.equal(b.git('ls-files', '-s'), index);
      assert.deepEqual(await listShelfGroups(repos), [group]);
    }
    unlinkSync(path.join(b.dir, extra));
    assert.equal((await take([], true))[0].ok, false);
    assert.equal(b.read(deleted), 'child\n');
    const [result] = await take([deleted]);
    assert.ok(result.ok, result.error);
    assert.deepEqual(state(), before);
    assert.deepEqual(await listShelfGroups(repos), []);
  });
}

for (const rename of [false, true]) {
  for (const keepChanges of [false, true]) {
    test('擱置前拒絕同時選取子檔與' + (rename ? '改名目的檔' : '暫存新增檔') + (keepChanges ? '（保留工作區）' : ''), async () => {
      const { a, b, repos } = await setup();
      const parent = 'target.txt';
      const child = parent + '/sub/nested.txt';
      if (rename) b.git('mv', 'same.txt', parent);
      else {
        writeFileSync(path.join(b.dir, parent), 'added\n');
        b.git('add', parent);
      }
      unlinkSync(path.join(b.dir, parent));
      mkdirSync(path.join(b.dir, parent, 'sub'), { recursive: true });
      writeFileSync(path.join(b.dir, child), 'nested\n');
      const paths = [child, parent, ...(rename ? ['same.txt'] : [])];
      const state = () => [a, b].map((r) => [
        r.git('ls-files', '-s'), r.git('status', '--porcelain=v2', '-uall'), r.git('stash', 'list'),
        ...['x.txt', 'same.txt', 'new.txt', child].map(r.read),
      ]);
      const before = state();
      const conflict = (e: Error) => e.message.includes(parent) && e.message.includes(child);
      await assert.rejects(b.repo.shelve('s', 'test', paths, keepChanges), conflict);
      assert.deepEqual(state(), before);

      let started = false;
      const shelve = a.repo.shelve.bind(a.repo);
      a.repo.shelve = (...args) => { started = true; return shelve(...args); };
      await assert.rejects(
        shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths }], 'test', { keepChanges }),
        (e) => e instanceof ShelveError && e.root === b.repo.root && conflict(e) && !e.rollbackErrors.length,
      );
      assert.equal(started, false);
      assert.deepEqual(state(), before);
      assert.deepEqual(await listShelfGroups(repos), []);
    });
  }
}

for (const keepChanges of [false, true]) for (const rename of [false, true]) {
  const mode = (rename ? '改名' : '一般') + (keepChanges ? '（保留工作區）' : '');
  test('資料夾內有暫存新檔，換成同名檔案時在第一個 repo 前拒絕 ' + mode, async () => {
    const t = await setup();
    const { b } = t;
    const added = folder + '/new.txt';
    b.commit('folder', { [deleted]: 'child\n' });
    if (rename) b.git('mv', 'same.txt', added);
    else {
      writeFileSync(path.join(b.dir, added), 'added\n');
      b.git('add', added);
    }
    rmSync(path.join(b.dir, folder), { recursive: true });
    writeFileSync(path.join(b.dir, folder), 'replacement\n');
    await rejectBeforeShelving(t, [added, deleted, folder, ...(rename ? ['same.txt'] : [])], keepChanges,
      (msg) => msg.includes(added) && msg.replace(added, '').includes(folder));
  });

  test('已暫存子檔漏選上層刪除時在第一個 repo 前拒絕 ' + mode, async () => {
    const t = await setup();
    const { b } = t;
    const p = 'same.txt';
    if (rename) b.git('mv', p, 'moved');
    else b.git('rm', p);
    mkdirSync(path.join(b.dir, p, 'sub'), { recursive: true });
    const child = p + '/sub/g';
    writeFileSync(path.join(b.dir, p, 'f'), 'first\n');
    writeFileSync(path.join(b.dir, child), 'second\n');
    b.git('add', p);
    writeFileSync(path.join(b.dir, child), 'working\n');
    if (rename) assert.ok((await b.repo.getWorkingChanges()).some((c) => c.oldPath === p));
    await rejectBeforeShelving(t, [child], keepChanges,
      (msg) => msg.includes(child) && /select.*same\.txt/i.test(msg.replace(child, '')));
  });
}

async function rejectBeforeShelving({ a, b, repos }: Awaited<ReturnType<typeof setup>>, paths: string[], keepChanges: boolean, matches: (msg: string) => boolean) {
  const state = () => [a, b].map((r) => [
    r.git('ls-files', '-s'), r.git('status', '--porcelain=v2', '-uall'), r.git('stash', 'list'),
    r.git('diff', '--binary'), ...r.git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean).map(r.read),
  ]);
  const before = state();
  let started = false;
  a.repo.shelve = async () => { started = true; return undefined; };
  await assert.rejects(
    shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths }], 'test', { keepChanges }),
    (e) => e instanceof ShelveError && e.root === b.repo.root && matches(e.message) && !e.rollbackErrors.length,
  );
  assert.equal(started, false);
  await assert.rejects(b.repo.shelve('s', 'test', paths, keepChanges), (e: Error) => matches(e.message));
  assert.deepEqual(state(), before);
  assert.deepEqual(await listShelfGroups(repos), []);
}

for (const mode of ['一起選取', '已暫存刪除', '已改名']) {
  test('擱置子檔案時上層檔案' + mode, async () => {
    const { a } = await setup();
    const paths = ['same.txt/f'];
    if (mode === '一起選取') {
      writeFileSync(path.join(a.dir, 'same.txt'), 'staged only\n');
      a.git('add', 'same.txt');
      unlinkSync(path.join(a.dir, 'same.txt'));
      paths.push('same.txt');
    } else if (mode === '已暫存刪除') a.git('rm', 'same.txt');
    else a.git('mv', 'same.txt', 'moved.txt');
    const index = a.git('ls-files', '-s');
    mkdirSync(path.join(a.dir, 'same.txt'));
    writeFileSync(path.join(a.dir, 'same.txt/f'), 'child\n');
    const hash = await a.repo.shelve('s', 'test', paths);
    assert.ok(hash);
    assert.equal(a.git('show', hash + '^3:same.txt/f'), 'child');
    if (mode === '一起選取') assert.equal(a.git('show', hash + '^2:same.txt'), 'staged only');
    else assert.equal(a.git('ls-files', '-s'), index);
  });
}

test('檔案換成同名資料夾：暫存的版本一起放回', async () => {
  const t = await setup();
  const { a } = t;
  unlinkSync(path.join(a.dir, 'same.txt'));
  mkdirSync(path.join(a.dir, 'same.txt'));
  writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'staged\n');
  a.git('add', '-A', 'same.txt');
  writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'working\n');
  const paths = ['same.txt', 'same.txt/in.txt'];
  await shelveAcross([{ repo: a.repo, paths }], 'x');
  const [group] = await listShelfGroups(t.repos);
  const [o] = await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, paths]]), remove: true });
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'dropped', undefined]);
  assert.equal(a.read('same.txt/in.txt'), 'working\n');
  assert.equal(a.git('show', ':same.txt/in.txt'), 'staged');
});

/** 兩段內容相同的檔案；擱置第一段的變更後，HEAD 把第一段改成別的內容 */
async function twins(staged: string, working: string) {
  const t = await setup();
  const block = (v: string) => ['begin', 'one', 'two', v, 'three', 'four', 'end'];
  const gap = Array.from({ length: 20 }, (_, i) => `gap ${i}`);
  const text = (first: string, second = 'value') => `${['top', ...block(first), ...gap, ...block(second)].join('\n')}\n`;
  t.a.commit('twins', { 'x.txt': text('value') });
  const group = await shelveStaged(t, text(staged), text(working));
  t.a.commit('later', { 'x.txt': text('later') });
  return { t, group, text };
}

test('HEAD 改了同一段，檔案另有內容相同的段落：暫存的版本不會套到另一段', async () => {
  const { t, group, text } = await twins('staged', 'value');
  const o = await unshelveX(t, group);
  assert.equal(`${t.a.git('show', ':x.txt')}\n`, text('later'));
  assert.deepEqual([o.removed, o.stagedKept], ['kept', ['x.txt']]);
});

test('HEAD 改了同一段，檔案另有內容相同的段落：工作區的變更不會套到另一段', async () => {
  const { t, group, text } = await twins('working', 'working');
  const o = await unshelveX(t, group);
  assert.equal(o.conflict, true);
  assert.match(t.a.read('x.txt')!, /<<<<<<<[^]*later[^]*=======[^]*working[^]*>>>>>>>/);
  assert.ok(t.a.read('x.txt')!.endsWith(text('later').slice(-60)));
});

test('同上，檔案又有未 commit 的修改：不套到另一段，留在擱置', async () => {
  const { t, group, text } = await twins('working', 'working');
  const mine = text('later').replace('gap 10', 'mine');
  writeFileSync(path.join(t.a.dir, 'x.txt'), mine);
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed], [false, undefined]);
  assert.equal(t.a.read('x.txt'), mine);
  assert.equal((await listShelfGroups(t.repos)).length, 1);
});

test('前面多了幾行、檔案又有未 commit 的修改：仍套到正確的位置', async () => {
  const t = await setup();
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const text = (changes: Record<number, string>, top = '') => `${top}${lines.map((l, i) => changes[i + 1] ?? l).join('\n')}\n`;
  t.a.commit('long', { 'x.txt': text({}) });
  const group = await shelveStaged(t, text({ 20: 'SHELVED' }), text({ 20: 'SHELVED' }));
  t.a.commit('later', { 'x.txt': text({}, 'top\ntop\n') });
  writeFileSync(path.join(t.a.dir, 'x.txt'), text({ 5: 'MINE' }, 'top\ntop\n'));
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed], [true, 'dropped']);
  assert.equal(t.a.read('x.txt'), text({ 5: 'MINE', 20: 'SHELVED' }, 'top\ntop\n'));
});

test('兩個 worktree 都是 detached HEAD，或擱置後切換了分支：仍歸給擱置時的 worktree，改名與部分取回後也是', async () => {
  const { a } = await setup();
  a.git('worktree', 'add', '-q', '--detach', `${a.dir}-wt`);
  a.git('checkout', '-q', '--detach');
  const wt = (await GitRepository.open('git', `${a.dir}-wt`))!;
  const repoOf = (root: string) => [a.repo, wt].find((r) => r.root === root);
  for (const f of ['one.txt', 'two.txt']) writeFileSync(path.join(wt.root, f), 'wt\n');
  await shelveAcross([{ repo: wt, paths: ['one.txt', 'two.txt'] }], 'x');
  const owners = async () => (await Promise.all([[a.repo, wt], [wt, a.repo]].map((r) => listShelfGroups(r)))).map((gs) => gs.map((g) => [g.name, ...g.entries.map((e) => e.root)]));
  const only = (name: string) => [[[name, wt.root]], [[name, wt.root]]];
  assert.deepEqual(await owners(), only('x'));

  const [group] = await listShelfGroups([a.repo, wt]);
  await renameShelfGroup(group, 'y', repoOf);
  assert.deepEqual(await owners(), only('y'));
  const [renamed] = await listShelfGroups([a.repo, wt]);
  await unshelveAcross(renamed, repoOf, { paths: new Map([[wt.root, ['one.txt']]]), remove: true });
  assert.deepEqual(await owners(), only('y'));
  a.git('-C', wt.root, 'switch', '-q', '-c', 'other');
  assert.deepEqual(await owners(), only('y'));

  // 只擱置部分段落與匯入的也相同
  for (const s of await a.repo.listShelves()) await a.repo.dropShelf(s.id);
  a.git('-C', wt.root, 'checkout', '-q', '--detach');
  writeFileSync(path.join(wt.root, 'x.txt'), 'part\n');
  const patch = await wt.rawFileDiff('x.txt');
  await shelveAcross([{ repo: wt, paths: [], partials: [{ path: 'x.txt', patch }] }], 'p');
  assert.deepEqual(await owners(), only('p'));
  const [s] = await a.repo.listShelves();
  await a.repo.dropShelf(s.id);
  await importAcross([{ repo: wt, patches: [patch] }], 'i');
  assert.deepEqual(await owners(), only('i'));
});

test('只有暫存的版本有變更、又放不回暫存區：回報為完全沒有取回', async () => {
  const t = await setup();
  const group = await shelveStaged(t, 'staged\n', 'a1\n');
  writeFileSync(path.join(t.a.dir, 'x.txt'), 'mine\n');
  t.a.git('add', 'x.txt');
  const o = await unshelveX(t, group);
  assert.deepEqual([o.removed, o.stagedKept, o.untouched], ['kept', ['x.txt'], ['x.txt']]);
  assert.deepEqual([t.a.read('x.txt'), t.a.git('show', ':x.txt')], ['mine\n', 'mine']);
});

test('後來在前面加了一份幾乎相同的內容，剛好占據原本的行號：仍套到原本那一段', async () => {
  const t = await setup();
  const block = (id: string, v: string) => [`${id} begin`, 'one', 'two', 'three', v, 'four', 'five', 'six', `${id} end`];
  const text = (v: string, extra: string[] = []) => ['top', ...extra, ...block('real', v), 'tail', ''].join('\n');
  t.a.commit('one', { 'x.txt': text('value') });
  const group = await shelveStaged(t, text('shelved'), text('shelved'));
  const copy = block('copy', 'value');
  t.a.commit('later', { 'x.txt': text('value', copy) });
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.removed], [true, 'dropped']);
  assert.equal(t.a.read('x.txt'), text('shelved', copy));
});

test('取回的檔案在工作區已刪除：不重新建立，留在擱置；同時取回的檔案有衝突時也一樣', async () => {
  const t = await setup();
  const { a } = t;
  const take = async (paths: string[]) => {
    const [group] = await listShelfGroups(t.repos);
    return (await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, paths]]), remove: true }))[0];
  };
  writeFileSync(path.join(a.dir, 'same.txt'), 'shelved\n');
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'same.txt'] }], 'x');
  a.commit('later', { 'x.txt': 'later\n' });
  unlinkSync(path.join(a.dir, 'same.txt'));
  for (const paths of [['same.txt'], ['x.txt', 'same.txt']]) {
    const o = await take(paths);
    assert.deepEqual([o.ok, o.conflict, o.removed], [false, undefined, undefined]);
    assert.deepEqual([a.read('same.txt'), a.read('x.txt')], [undefined, 'later\n']);
  }
  assert.equal(a.git('diff', '--name-only', '--diff-filter=U'), '');
});

test('檔案換成同名資料夾，只選刪除的那一項：資料夾裡的檔案一起取回，不遺失', async () => {
  for (const tracked of [true, false]) {
    const t = await setup();
    const { a } = t;
    unlinkSync(path.join(a.dir, 'same.txt'));
    mkdirSync(path.join(a.dir, 'same.txt'));
    writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'staged\n');
    if (tracked) a.git('add', '-A', 'same.txt');
    writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'working\n');
    await shelveAcross([{ repo: a.repo, paths: ['same.txt', 'same.txt/in.txt'] }], 'x');
    const [group] = await listShelfGroups(t.repos);
    const [o] = await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, ['same.txt']]]), remove: true });
    assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'dropped', undefined]);
    assert.equal(a.read('same.txt/in.txt'), 'working\n');
    if (tracked) assert.equal(a.git('show', ':same.txt/in.txt'), 'staged');
  }
});

test('取回前檢查所有 repo 的子檔刪除，未選上層時第一個 repo 也不能先套用', async () => {
  const { a, b, repos, repoOf } = await folderToFile('未暫存刪除');
  b.git('add', '-A', '--', folder);
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }, { repo: b.repo, paths: [deleted, folder] }], 'test');
  const [group] = await listShelfGroups(repos);
  for (const untracked of [new Map<string, string[]>(), undefined]) {
    const result = await unshelveAcross(group, repoOf, {
      paths: new Map([[a.repo.root, ['x.txt']], [b.repo.root, [deleted]]]), untracked, remove: true,
    });
    assert.ok(result.some((o) => o.root === b.repo.root && o.error?.includes(folder)));
    assert.equal(a.read('x.txt'), 'a1\n');
    assert.equal(b.read(deleted), 'child\n');
    assert.deepEqual(await listShelfGroups(repos), [group]);
  }
});

test('整個資料夾換成已暫存的檔案，分批取回時每個子檔只刪一次', async () => {
  const { b, repos, repoOf } = await setup();
  const folder = '上層 [1]';
  const children = Array.from({ length: 211 }, (_, i) => folder + '/f ' + i);
  b.commit('folder', Object.fromEntries(children.map((p) => [p, p + '\n'])));
  rmSync(path.join(b.dir, folder), { recursive: true });
  writeFileSync(path.join(b.dir, folder), 'index\n');
  b.git('add', '-A', '--', folder);
  writeFileSync(path.join(b.dir, folder), 'working\n');
  const paths = [folder, ...children];
  const index = b.git('ls-files', '-s');
  await b.repo.shelve('s', 'test', paths);
  const [group] = await listShelfGroups(repos);
  const [result] = await unshelveAcross(group, repoOf, {
    paths: new Map([[b.repo.root, paths]]), untracked: new Map(), remove: true,
  });
  assert.equal(result.removed, 'dropped', result.error?.slice(-150));
  assert.equal(b.read(folder), 'working\n');
  assert.equal(b.git('ls-files', '-s'), index);
  assert.equal(b.read('x.txt'), 'b2\n');
});

for (const direct of [false, true]) {
  test('移除子檔刪除時不可改掉上層的擱置版本' + (direct ? '（直接移除）' : ''), async () => {
    const { b, repos, repoOf } = await folderToFile('未暫存刪除');
    b.git('add', '-A', '--', folder);
    writeFileSync(path.join(b.dir, folder), 'working\n');
    writeFileSync(path.join(b.dir, 'x.txt'), 'another\n');
    await b.repo.shelve('s', 'test', [deleted, folder, 'x.txt']);
    const [group] = await listShelfGroups(repos);
    const index = b.git('ls-files', '-s');
    if (direct) await assert.rejects(b.repo.removeFromShelf('s', [deleted], []), /dir\/target/);
    else {
      const [result] = await unshelveAcross(group, repoOf, {
        paths: new Map([[b.repo.root, [deleted, 'x.txt']]]), untracked: new Map(), remove: true,
      });
      assert.equal(result.ok, false);
      assert.match(result.error!, /select.*dir\/target/i);
    }
    assert.equal(b.read(deleted), 'child\n');
    assert.equal(b.read('x.txt'), 'b2\n');
    assert.equal(b.git('ls-files', '-s'), index);
    assert.deepEqual(await listShelfGroups(repos), [group]);
    const hash = group.entries[0].shelf.hash;
    assert.equal(b.git('show', hash + ':' + folder), 'working');
    assert.equal(b.git('show', hash + '^2:' + folder), 'replacement');
  });
}

test('暫存後立刻改成大小與時間都相同的內容：以工作區的內容合併', async () => {
  const t = await setup();
  t.a.git('config', 'core.trustctime', 'false');
  const group = await shelveStaged(t, 'staged\n', 'working\n');
  const file = path.join(t.a.dir, 'x.txt');
  const time = new Date('2026-01-01T00:00:00Z');
  const write = (content: string) => {
    writeFileSync(file, content);
    utimesSync(file, time, time);
  };
  write('m1\n');
  t.a.git('add', 'x.txt');
  write('a1\n');
  utimesSync(path.join(t.a.dir, '.git/index'), time, time);
  const o = await unshelveX(t, group);
  assert.deepEqual([o.ok, o.conflict, o.stagedKept], [true, undefined, ['x.txt']]);
  assert.deepEqual([t.a.read('x.txt'), t.a.git('show', ':x.txt')], ['working\n', 'm1']);
});

test('檔案換成同名資料夾，暫存的版本放不回去：連同上層的刪除留在擱置', async () => {
  const t = await setup();
  const { a } = t;
  unlinkSync(path.join(a.dir, 'same.txt'));
  mkdirSync(path.join(a.dir, 'same.txt'));
  writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'staged\n');
  a.git('add', '-A', 'same.txt');
  writeFileSync(path.join(a.dir, 'same.txt/in.txt'), 'working\n');
  const paths = ['same.txt', 'same.txt/in.txt'];
  await shelveAcross([{ repo: a.repo, paths }], 'x');
  writeFileSync(path.join(a.dir, 'same.txt'), 'mine\n');
  a.git('add', 'same.txt');
  writeFileSync(path.join(a.dir, 'same.txt'), 'same\n');
  const [group] = await listShelfGroups(t.repos);
  const [o] = await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, paths]]), remove: true });
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'kept', ['same.txt/in.txt']]);
  assert.equal(a.git('show', `${(await a.repo.listShelves())[0].hash}^2:same.txt/in.txt`), 'staged');
});

test('已暫存的刪除與改名：可以擱置，取回後暫存狀態相同；擱置失敗時也還原', async () => {
  const t = await setup();
  const { a, b } = t;
  a.git('add', '-A');
  a.commit('clean', { 'old.txt': 'one\ntwo\nthree\nfour\n', 'gone.txt': 'gone\n' });
  a.git('mv', 'old.txt', 'new-name.txt');
  a.git('rm', '-q', 'gone.txt');
  writeFileSync(path.join(a.dir, 'new-name.txt'), 'one\ntwo\nthree\nFOUR\n');
  const before = a.git('status', '--porcelain');
  assert.match(before, /^D {2}gone\.txt\nRM old\.txt -> new-name\.txt$/);
  const paths = ['old.txt', 'new-name.txt', 'gone.txt'];
  await shelveAcross([{ repo: a.repo, paths }], 'x');
  assert.equal(a.git('status', '--porcelain'), '');
  const [group] = await listShelfGroups(t.repos);
  const take = async () => (await unshelveAcross(group, t.repoOf, { paths: new Map([[a.repo.root, paths]]), remove: true }))[0];

  // 目的地已有使用者的新檔：不覆蓋
  writeFileSync(path.join(a.dir, 'new-name.txt'), 'mine\n');
  assert.equal((await take()).ok, false);
  assert.equal(a.read('new-name.txt'), 'mine\n');
  assert.equal(a.read('gone.txt'), 'gone\n');
  unlinkSync(path.join(a.dir, 'new-name.txt'));

  const o = await take();
  assert.deepEqual([o.ok, o.removed, o.stagedKept], [true, 'dropped', undefined]);
  assert.equal(a.git('status', '--porcelain'), before);

  await assert.rejects(shelveAcross([{ repo: a.repo, paths }, { repo: b.repo, paths: ['../escape.txt'] }], 'x'), ShelveError);
  assert.equal(a.git('status', '--porcelain'), before);
});

test('取回已套用後整理失敗，重試只補做整理', async () => {
  const { a, repos, repoOf } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt'] }], 'test');
  const [group] = await listShelfGroups(repos);
  const paths = await allPaths(group, repoOf);
  const take = async () => (await unshelveAcross(group, repoOf, { paths, remove: true }))[0];
  const restore = a.repo.restoreStaged.bind(a.repo);
  const apply = a.repo.unshelve.bind(a.repo);
  let count = 0;
  a.repo.unshelve = (...args) => { count++; return apply(...args); };
  a.repo.restoreStaged = async () => { throw new Error('failed'); };
  assert.equal((await take()).applied, true);
  a.repo.restoreStaged = restore;
  assert.equal((await take()).removed, 'dropped');
  assert.equal(count, 1);
});

for (const keepChanges of [false, true]) for (const modified of [false, true]) {
  test('取消追蹤後同時擱置刪除及新檔 ' + [keepChanges, modified], async () => {
    const { a, repos, repoOf } = await setup();
    const p = 'same.txt';
    a.git('rm', '--cached', p);
    if (modified) writeFileSync(path.join(a.dir, p), 'replacement\n');
    const state = () => [a.read(p), a.git('ls-files', '-s'), a.git('status', '--porcelain=v2', '-uall')];
    const before = state();
    await assert.rejects(a.repo.shelve('one', 'test', [p], keepChanges), /select.*same\.txt/i);
    assert.deepEqual(state(), before);
    await shelveAcross([{ repo: a.repo, paths: [p], paired: [p] }], 'test', { keepChanges });
    if (keepChanges) {
      assert.deepEqual(state(), before);
      a.git('checkout', 'HEAD', '--', p);
    }
    assert.equal(a.read(p), 'same\n');
    assert.equal(a.git('show', ':' + p), 'same');
    const [group] = await listShelfGroups(repos);
    const files = await a.repo.getShelfFiles(group.entries[0].shelf);
    const [o] = await unshelveAcross(group, repoOf, {
      paths: new Map([[a.repo.root, files.filter((f) => !f.untracked).map((f) => f.path)]]),
      untracked: new Map([[a.repo.root, files.filter((f) => f.untracked).map((f) => f.path)]]), remove: true,
    });
    assert.equal(o.removed, 'dropped', o.error);
    assert.deepEqual(state(), before);
  });
}

for (const rename of [false, true]) {
  test('舊擱置同名兩項一起取回時保護現有檔案 ' + rename, async () => {
    const { a, repoOf, repos } = await setup();
    a.git('add', '-A');
    a.git('commit', '-qm', 'clean');
    const p = 'same.txt';
    if (rename) a.git('mv', p, 'renamed');
    else a.git('rm', '--cached', p);
    writeFileSync(path.join(a.dir, p), 'replacement\n');
    a.git('stash', 'push', '-u', '-m', 'shelf:dup test');
    const hash = a.git('commit-tree', 'stash^2^{tree}', '-p', 'stash^1', '-p', 'stash^2', '-p', 'stash^3', '-m', 'shelf:dup test');
    a.git('update-ref', 'refs/branchloft/shelf/dup', hash);
    const [group] = await listShelfGroups(repos);
    const take = () => unshelveAcross(group, repoOf, {
      paths: new Map([[a.repo.root, rename ? [p, 'renamed'] : [p]]]), untracked: new Map([[a.repo.root, [p]]]),
      overwrite: new Map([[a.repo.root, [p]]]), remove: true,
    });
    writeFileSync(path.join(a.dir, p), 'mine\n');
    assert.equal((await take())[0].ok, false);
    assert.equal(a.read(p), 'mine\n');
    assert.deepEqual(await listShelfGroups(repos), [group]);
    a.git('checkout', 'HEAD', '--', p);
    const [o] = await take();
    assert.equal(o.removed, 'dropped', o.error);
    assert.equal(a.read(p), 'replacement\n');
    assert.equal(a.git('ls-files', '--', p), '');
    if (rename) assert.equal(a.read('renamed'), 'same\n');
  });
}

for (const fail of ['restoreStaged', 'removeFromShelf'] as const) {
  test('整理中斷後改選其他檔再回來，保留未選的暫存版與進度 ' + fail, async () => {
    const { a, repos, repoOf } = await setup();
    a.git('add', 'x.txt');
    writeFileSync(path.join(a.dir, 'x.txt'), 'working\n');
    writeFileSync(path.join(a.dir, 'same.txt'), 'another\n');
    await a.repo.shelve('s', 'test', ['x.txt', 'same.txt', 'new.txt']);
    const take = async (files: string[]) => (await unshelveAcross((await listShelfGroups(repos))[0], repoOf, {
      paths: new Map([[a.repo.root, files]]), remove: true,
    }))[0];
    const original = a.repo[fail];
    a.repo[fail] = async () => { throw new Error('busy'); };
    const first = await take(['x.txt', 'new.txt']);
    assert.ok(first.applied);
    Object.assign(a.repo, { [fail]: original });
    const second = await take(['same.txt']);
    assert.equal(second.removed, 'kept', second.error);
    assert.equal(a.read('same.txt'), 'another\n');
    const [remaining] = await a.repo.listShelves();
    assert.equal(a.git('show', remaining.hash + '^2:x.txt'), 'a2');
    assert.equal(a.git('show', remaining.hash + ':x.txt'), 'working');
    const last = await take(['x.txt', 'new.txt']);
    assert.equal(last.removed, 'dropped', last.error);
    assert.equal(a.read('new.txt'), 'a-new\n');
    assert.equal(a.read('x.txt'), 'working\n');
    assert.equal(a.git('show', ':x.txt'), 'a2');
  });
}

for (const mode of ['原選取', '加選', '改選再回來', '只移除上層', '多層跨批次']) {
  test('取回重試不再刪除已套用的子檔 ' + mode, async () => {
    const { b, repos, repoOf } = await setup();
    const many = mode === '多層跨批次';
    const parent = many ? 'dir/a [1]' : 'a';
    const children = many ? Array.from({ length: 211 }, (_, i) => parent + '/sub/f' + i) : ['a/f', 'a/g'];
    b.commit('folder', Object.fromEntries(children.map((p) => [p, p + '\n'])));
    rmSync(path.join(b.dir, parent), { recursive: true });
    writeFileSync(path.join(b.dir, parent), 'stage\n');
    b.git('add', '-A', '--', parent);
    writeFileSync(path.join(b.dir, parent), 'work\n');
    writeFileSync(path.join(b.dir, 'x.txt'), 'other\n');
    const index = b.git('ls-files', '-s');
    const paths = [parent, ...children];
    await b.repo.shelve('retry', 'test', [...paths, 'x.txt']);
    const take = async (selected: string[]) => (await unshelveAcross((await listShelfGroups(repos))[0], repoOf, {
      paths: new Map([[b.repo.root, selected]]), untracked: new Map(), remove: true,
    }))[0];
    const lock = path.join(b.dir, '.git', many ? 'index.lock' : 'refs/branchloft/shelf/retry.lock');
    writeFileSync(lock, '', { flag: 'wx' });
    try {
      const first = await take(paths);
      assert.ok(first.applied && !first.ok, first.error);
      assert.equal(b.read(parent), 'work\n');
    } finally {
      unlinkSync(lock);
    }
    if (mode === '改選再回來') assert.equal((await take(['x.txt'])).removed, 'kept');
    const restored = mode === '只移除上層' ? [] : children.slice(0, many ? 201 : 1);
    if (restored.length) b.git('restore', '--staged', '--worktree', '--source=HEAD', '--', ...restored);
    else unlinkSync(path.join(b.dir, parent));
    const selected = mode === '加選' ? [...paths, 'x.txt'] : paths;
    const apply = b.repo['applyToWorktree'].bind(b.repo);
    let patch = '';
    b.repo['applyToWorktree'] = async (...args) => {
      patch = args[0].toString();
      return apply(...args);
    };
    const retry = await take(selected);
    assert.ok(retry.ok, retry.error);
    assert.equal(patch.match(/^diff --git /gm)?.length, restored.length + (mode === '加選' ? 2 : 1));
    for (const p of children.slice(restored.length)) assert.ok(!patch.includes(p), p);
    assert.equal(b.read(parent), 'work\n');
    assert.equal(b.git('ls-files', '-s'), index);
    const kept = !selected.includes('x.txt') && mode !== '改選再回來';
    assert.equal(retry.removed, kept ? 'kept' : 'dropped');
    assert.equal(b.read('x.txt'), kept ? 'b2\n' : 'other\n');
    if (kept) {
      const [shelf] = await b.repo.listShelves();
      assert.deepEqual((await b.repo.getShelfFiles(shelf)).map((f) => f.path), ['x.txt']);
      assert.equal(b.git('show', shelf.hash + ':x.txt'), 'other');
    }
  });
}

for (const how of ['捨棄', 'checkout', '採用我的', '提交', '只改工作區', '只改暫存區']) {
  test('取回衝突清理失敗後只重套與 HEAD 相同的檔案 ' + how, async () => {
    const { a, repos, repoOf } = await setup();
    writeFileSync(path.join(a.dir, 'same.txt'), 'another\n');
    await a.repo.shelve('s', 'mine', ['x.txt', 'same.txt']);
    a.commit('later', { 'x.txt': 'later\n' });
    const [group] = await listShelfGroups(repos);
    const take = async () => (await unshelveAcross(group, repoOf, {
      paths: new Map([[a.repo.root, ['x.txt', 'same.txt']]]), remove: true, label: 'Shelf: mine',
    }))[0];
    const remove = a.repo.removeFromShelf;
    a.repo.removeFromShelf = async () => { throw new Error('busy'); };
    assert.ok((await take()).conflict);
    a.repo.removeFromShelf = remove;
    if (how === '捨棄') await a.repo.rollback((await a.repo.getWorkingChanges()).filter((c) => c.path === 'x.txt'));
    else if (how === '採用我的') await a.repo.acceptConflictSide(['x.txt'], 'ours');
    else if (how === '提交') a.commit('resolve', { 'x.txt': 'resolved\n' });
    else a.git('checkout', 'HEAD', '--', 'x.txt');
    if (how === '只改工作區' || how === '只改暫存區') {
      writeFileSync(path.join(a.dir, 'x.txt'), 'mine\n');
      if (how === '只改暫存區') {
        a.git('add', 'x.txt');
        writeFileSync(path.join(a.dir, 'x.txt'), 'later\n');
      }
      const state = () => [a.read('x.txt'), a.git('ls-files', '-s')];
      const before = state();
      const blocked = await take();
      assert.match(blocked.error ?? '', /commit.*discard.*delete.*shelf/i);
      assert.deepEqual(state(), before);
      assert.deepEqual(await listShelfGroups(repos), [group]);
      a.git('checkout', 'HEAD', '--', 'x.txt');
    }
    const retry = await take();
    assert.ok(retry.conflict, retry.error);
    assert.equal(retry.removed, 'dropped');
    assert.deepEqual(await a.repo.conflictedPaths(), ['x.txt']);
    assert.equal((await a.repo.conflictLabels()).theirs, 'Shelf: mine');
    assert.equal(a.git('show', ':3:x.txt'), 'a2');
    assert.equal(a.read('same.txt'), 'another\n');
  });
}

test('手動解決後重試不可把同一筆擱置重新套成衝突', async () => {
  const { a, repos, repoOf } = await setup();
  await a.repo.shelve('s', 'mine', ['x.txt']);
  a.commit('later', { 'x.txt': 'later\n' });
  const [group] = await listShelfGroups(repos);
  const take = async () => (await unshelveAcross(group, repoOf, {
    paths: new Map([[a.repo.root, ['x.txt']]]), remove: true,
  }))[0];
  const remove = a.repo.removeFromShelf;
  a.repo.removeFromShelf = async () => { throw new Error('busy'); };
  assert.ok((await take()).conflict);
  a.repo.removeFromShelf = remove;
  writeFileSync(path.join(a.dir, 'x.txt'), 'resolved\n');
  a.git('add', 'x.txt');
  for (let i = 0; i < 2; i++) {
    const o = await take();
    assert.equal(o.conflict, undefined);
    assert.match(o.error ?? '', /x\.txt/);
    assert.equal(a.read('x.txt'), 'resolved\n');
    assert.equal(a.git('show', ':x.txt'), 'resolved');
    assert.deepEqual(await listShelfGroups(repos), [group]);
    assert.equal((await a.repo.conflictLabels()).theirs, 'stash');
  }
});

for (const resolved of [false, true]) {
  test('擱置衝突清理失敗後依索引回報衝突 ' + resolved, async () => {
    const { a, repos, repoOf } = await setup();
    writeFileSync(path.join(a.dir, 'same.txt'), 'another\n');
    await a.repo.shelve('s', 'mine', ['x.txt', 'same.txt']);
    a.commit('later', { 'x.txt': 'later\n' });
    const [group] = await listShelfGroups(repos);
    const take = async () => (await unshelveAcross(group, repoOf, {
      paths: new Map([[a.repo.root, ['x.txt', 'same.txt']]]), remove: true, label: 'Shelf: mine',
    }))[0];
    const remove = a.repo.removeFromShelf;
    a.repo.removeFromShelf = async () => { throw new Error('busy'); };
    const first = await take();
    assert.ok(first.conflict && first.applied);
    a.repo.removeFromShelf = remove;
    if (resolved) a.git('add', '--', 'x.txt');
    else a.git('restore', '--', 'same.txt');
    const result = await take();
    assert.equal(result.conflict, resolved ? undefined : true);
    assert.equal(result.removed, 'dropped', result.error);
    assert.equal(a.read('same.txt'), 'another\n');
    if (!resolved) assert.equal((await a.repo.conflictLabels()).theirs, 'Shelf: mine');
  });
}

for (const extra of [false, true]) {
  test('改名移出後一次取回同名上層檔案 ' + extra, async () => {
    const { b, repoOf, repos } = await setup();
    b.commit('init', { 'a/f': 'first\n', ...(extra ? { 'a/g': 'second\n' } : {}) });
    b.git('mv', 'a/f', 'moved');
    rmSync(path.join(b.dir, 'a'), { recursive: true, force: true });
    writeFileSync(path.join(b.dir, 'a'), 'replacement\n');
    const tracked = ['a/f', 'moved', ...(extra ? ['a/g'] : [])];
    const index = b.git('ls-files', '-s');
    await b.repo.shelve('s', 'test', [...tracked, 'a']);
    const [group] = await listShelfGroups(repos);
    const files = await b.repo.getUnshelveFiles(group.entries[0].shelf);
    assert.ok(files.some((f) => f.oldPath === 'a/f'));
    assert.ok(files.some((f) => f.path === 'a' && !f.exists));
    const take = (paths: string[]) => unshelveAcross(group, repoOf, {
      paths: new Map([[b.repo.root, paths]]), untracked: new Map([[b.repo.root, ['a']]]), remove: true,
    });
    assert.equal((await take(extra ? ['a/g'] : []))[0].ok, false);
    writeFileSync(path.join(b.dir, 'a/extra'), 'mine\n');
    assert.equal((await take(tracked))[0].ok, false);
    assert.equal(b.read('a/extra'), 'mine\n');
    assert.equal(b.read('a/f'), 'first\n');
    unlinkSync(path.join(b.dir, 'a/extra'));
    const [o] = await take(tracked);
    assert.equal(o.removed, 'dropped', o.error);
    assert.equal(b.read('moved'), 'first\n');
    assert.equal(b.read('a'), 'replacement\n');
    assert.equal(b.git('ls-files', '-s'), index);
  });
}

for (const untracked of [true, false]) {
  test('舊擱置的同名項目只取回並移除所選的一種 ' + untracked, async () => {
    const { a, repoOf, repos } = await setup();
    a.git('add', '-A');
    a.git('commit', '-qm', 'clean');
    a.git('mv', 'same.txt', 'renamed');
    writeFileSync(path.join(a.dir, 'same.txt'), 'replacement\n');
    a.git('stash', 'push', '-u', '-m', 'shelf:dup test');
    // 已追蹤的版本記錄改名，第三個 parent 保存同名的新檔。
    const hash = a.git('commit-tree', 'stash^2^{tree}', '-p', 'stash^1', '-p', 'stash^2', '-p', 'stash^3', '-m', 'shelf:dup test');
    a.git('update-ref', 'refs/branchloft/shelf/dup', hash);
    const [group] = await listShelfGroups(repos);
    const selected = new Map([[a.repo.root, ['same.txt']]]);
    const [o] = await unshelveAcross(group, repoOf, {
      paths: untracked ? new Map([[a.repo.root, []]]) : new Map([[a.repo.root, ['same.txt', 'renamed']]]),
      untracked: untracked ? selected : new Map(), overwrite: untracked ? selected : new Map(), remove: true,
    });
    assert.equal(o.removed, 'kept', o.error);
    const rest = await a.repo.getShelfFiles((await a.repo.listShelves())[0]);
    assert.ok(rest.length && rest.every((f) => !!f.untracked !== untracked));
    if (untracked) assert.equal(a.read('same.txt'), 'replacement\n');
    else assert.equal(a.read('same.txt'), undefined);
  });
}

test('取回中途上層被占用，重試不重複套用已追蹤的檔案', async () => {
  const { a, repos, repoOf } = await setup();
  mkdirSync(path.join(a.dir, 'dir'));
  writeFileSync(path.join(a.dir, 'dir/f'), 'new');
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'dir/f'] }], 'test');
  const [group] = await listShelfGroups(repos);
  const paths = await allPaths(group, repoOf);
  const take = async () => (await unshelveAcross(group, repoOf, { paths, remove: true }))[0];
  const original = a.repo['applyToWorktree'].bind(a.repo);
  let count = 0;
  a.repo['applyToWorktree'] = async (...args) => {
    await original(...args);
    count++;
    writeFileSync(path.join(a.dir, 'dir'), 'mine');
  };
  const first = await take();
  assert.equal(first.applied, true);
  assert.equal(a.read('dir'), 'mine');
  assert.equal(a.read('x.txt'), 'a2\n');
  unlinkSync(path.join(a.dir, 'dir'));
  assert.equal((await take()).removed, 'dropped');
  assert.equal(count, 1);
  assert.equal(a.read('dir/f'), 'new');
});

for (const kind of ['tracked', 'untracked', 'staged', 'index-only']) {
  test('取回失敗後捨棄再取回，不可只刪除擱置 ' + kind, async () => {
    const { a, repoOf, repos } = await setup();
    const file = kind === 'untracked' ? 'new.txt' : 'x.txt';
    if (kind === 'staged' || kind === 'index-only') {
      writeFileSync(path.join(a.dir, file), 'staged\n');
      a.git('add', file);
      writeFileSync(path.join(a.dir, file), kind === 'staged' ? 'a2\n' : 'a1\n');
    }
    await shelveAcross([{ repo: a.repo, paths: [file] }], 'test', { id: 'retry' });
    const [group] = await listShelfGroups(repos);
    const paths = new Map([[a.repo.root, [file]]]);
    const take = async () => (await unshelveAcross(group, repoOf, { paths, remove: true }))[0];
    const lock = path.join(a.dir, '.git', kind === 'staged' ? 'index.lock' : 'refs/branchloft/shelf/retry.lock');
    writeFileSync(lock, '');
    try {
      const result = await take();
      assert.equal(result.applied, true, result.error);
      assert.equal(result.ok, false);
    } finally {
      unlinkSync(lock);
    }
    if (kind === 'untracked') unlinkSync(path.join(a.dir, file));
    else await a.repo.rollback((await a.repo.getWorkingChanges()).filter((c) => c.path === file));
    const again = await take();
    assert.equal(again.ok, true, again.error);
    assert.equal(a.read(file), kind === 'untracked' ? 'a-new\n' : kind === 'index-only' ? 'a1\n' : 'a2\n');
    if (kind === 'staged' || kind === 'index-only') assert.equal(a.git('show', ':' + file), 'staged');
    assert.equal(again.removed, 'dropped');
  });
}

test('取回重試不可刪掉被新內容取代的未追蹤檔案或擱置', async () => {
  const { a, repoOf, repos } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }], 'test');
  const [group] = await listShelfGroups(repos);
  const paths = await allPaths(group, repoOf);
  const take = async () => (await unshelveAcross(group, repoOf, { paths, remove: true }))[0];
  const remove = a.repo.removeFromShelf;
  a.repo.removeFromShelf = async () => { throw new Error('busy'); };
  assert.equal((await take()).applied, true);
  a.repo.removeFromShelf = remove;
  writeFileSync(path.join(a.dir, 'new.txt'), 'other\n');
  assert.equal((await take()).ok, false);
  assert.equal(a.read('new.txt'), 'other\n');
  assert.equal((await a.repo.listShelves()).length, 1);
  unlinkSync(path.join(a.dir, 'new.txt'));
  assert.equal((await take()).removed, 'dropped');
  assert.equal(a.read('new.txt'), 'a-new\n');
});

test('取回只完成追蹤部分，捨棄後重試仍要套用該部分', async () => {
  const { a, repos, repoOf } = await setup();
  await shelveAcross([{ repo: a.repo, paths: ['x.txt', 'new.txt'] }], 'test');
  const [group] = await listShelfGroups(repos);
  const paths = await allPaths(group, repoOf);
  const take = async () => (await unshelveAcross(group, repoOf, { paths, remove: true }))[0];
  const original = a.repo['applyToWorktree'].bind(a.repo);
  a.repo['applyToWorktree'] = async (...args) => {
    await original(...args);
    writeFileSync(path.join(a.dir, 'new.txt'), 'mine');
  };
  assert.equal((await take()).applied, true);
  a.repo['applyToWorktree'] = original;
  await a.repo.rollback((await a.repo.getWorkingChanges()).filter((c) => c.path === 'x.txt'));
  unlinkSync(path.join(a.dir, 'new.txt'));
  assert.equal((await take()).removed, 'dropped');
  assert.equal(a.read('x.txt'), 'a2\n');
  assert.equal(a.read('new.txt'), 'a-new\n');
});
