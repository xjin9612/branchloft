// 還原 commit 中選取檔案的變更：反向套用到工作區，不建立 commit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { ApplyConflictError, GitRepository } from '../src/git/repository';
import { makeRepo } from './helpers';

const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

async function setup() {
  const r = makeRepo();
  const left = r.commit('base', { 'a.txt': LINES, 'gone.txt': 'gone\n', 'old name.txt': LINES.replaceAll('line', 'row'), 'other.txt': 'other\n' });
  r.git('rm', '-q', 'gone.txt');
  r.git('mv', 'old name.txt', 'new name.txt');
  const right = r.commit('change', { 'a.txt': LINES.replace('line 2\n', 'CHANGED\n'), 'added.txt': 'added\n', 'other.txt': 'other changed\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  const read = (f: string) => readFileSync(path.join(r.dir, f), 'utf8');
  const write = (f: string, c: string) => writeFileSync(path.join(r.dir, f), c);
  const has = (f: string) => existsSync(path.join(r.dir, f));
  return { ...r, repo, left, right, read, write, has };
}

test('修改、新增、刪除、改名：只還原選取的檔案，暫存區與 HEAD 不變', async () => {
  const { repo, git, left, right, read, has } = await setup();
  await repo.revertFiles([{ left, right, paths: ['a.txt'] }, { left, right, paths: ['added.txt'] }, { left, right, paths: ['gone.txt'] }, { left, right, paths: ['old name.txt', 'new name.txt'] }]);
  assert.equal(read('a.txt'), LINES);
  assert.equal(has('added.txt'), false);
  assert.equal(read('gone.txt'), 'gone\n');
  assert.deepEqual([has('old name.txt'), has('new name.txt')], [true, false]);
  assert.equal(read('other.txt'), 'other changed\n', '沒選的不動');
  assert.equal(git('rev-parse', 'HEAD'), right);
  assert.equal(git('diff', '--cached', '--name-only'), '');
});

test('同一檔案後來的其他修改與本機修改保留', async () => {
  const { repo, left, right, read, write } = await setup();
  write('a.txt', read('a.txt').replace('line 28\n', 'LOCAL\n'));
  await repo.revertFiles([{ left, right, paths: ['a.txt'] }]);
  assert.equal(read('a.txt'), LINES.replace('line 28\n', 'LOCAL\n'));
});

test('同一段後來又改過，檔案另有內容相同的段落：以衝突標示，不還原另一段', async () => {
  const r = makeRepo();
  const block = (v: string) => ['begin', 'one', 'two', v, 'three', 'four', 'end'];
  const text = (first: string) => ['top', ...block(first), ...LINES.trim().split('\n'), ...block('new')].join('\n') + '\n';
  const left = r.commit('base', { 'a.txt': text('old') });
  const right = r.commit('change', { 'a.txt': text('new') });
  r.commit('later', { 'a.txt': text('later') });
  const repo = (await GitRepository.open('git', r.dir))!;
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['a.txt'] }]), ApplyConflictError);
  const now = readFileSync(path.join(r.dir, 'a.txt'), 'utf8');
  assert.ok(now.endsWith(text('later').slice(-60)));
  assert.match(now, /<<<<<<<[^]*later[^]*old[^]*>>>>>>>/);
});

test('第一個 commit 與合併變更中不存在的一側', async () => {
  const { repo, left, right, has, read } = await setup();
  await repo.revertFiles([{ left: '', right: left, paths: ['a.txt'] }]).catch(() => undefined);
  assert.equal(has('a.txt'), true, '後來改過，不能直接刪掉');
  const root = await setup();
  root.git('checkout', '-q', '--detach', root.left);
  await root.repo.revertFiles([{ left: '', right: root.left, paths: ['a.txt'] }]);
  assert.equal(root.has('a.txt'), false);
  await repo.revertFiles([{ left, right: '', paths: ['gone.txt'] }]);
  assert.equal(read('gone.txt'), 'gone\n');
  assert.ok(right);
});

test('後來改過同一行：以衝突標記留在檔案中，並丟出錯誤', async () => {
  const { repo, commit, left, right, read } = await setup();
  commit('later', { 'a.txt': LINES.replace('line 2\n', 'LATER\n') });
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['a.txt'] }]));
  assert.deepEqual(await repo.conflictedPaths(), ['a.txt']);
  assert.match(read('a.txt'), /<{7}[\s\S]*LATER[\s\S]*line 2[\s\S]*>{7}/);
});

test('本機改了同一行而套不上：整批都不動', async () => {
  const { repo, left, right, read, write } = await setup();
  const local = read('a.txt').replace('CHANGED\n', 'LOCAL\n');
  write('a.txt', local);
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['a.txt'] }, { left, right, paths: ['added.txt'] }]));
  assert.equal(read('a.txt'), local);
  assert.equal(read('added.txt'), 'added\n');
  assert.deepEqual(await repo.conflictedPaths(), []);
});

test('不接受 hash 以外的 revision 與 repo 外的路徑', async () => {
  const { repo, left, right } = await setup();
  await assert.rejects(repo.revertFiles([{ left: '--output=x', right, paths: ['a.txt'] }]));
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['../a.txt'] }]));
});

test('依日期排序：仍保證子先於父', async () => {
  const r = makeRepo();
  r.commit('base', {}, '2026-01-01T00:00:00Z');
  r.git('checkout', '-q', '-b', 'side');
  r.commit('side old', {}, '2026-01-02T00:00:00Z');
  r.commit('side new', {}, '2026-01-05T00:00:00Z');
  r.git('checkout', '-q', 'main');
  r.commit('main old', {}, '2026-01-03T00:00:00Z');
  r.commit('main new', {}, '2026-01-04T00:00:00Z');
  const repo = (await GitRepository.open('git', r.dir))!;
  const { EMPTY_FILTER } = await import('../src/shared/protocol');
  const list = async (dateOrder: boolean) => {
    const out: string[] = [];
    await repo.streamLog(EMPTY_FILTER, 100, (b) => out.push(...b.map((c) => c.subject)), undefined, true, dateOrder);
    return out;
  };
  assert.deepEqual(await list(true), ['side new', 'main new', 'main old', 'side old', 'base']);
  assert.notDeepEqual(await list(false), await list(true));
});

test('改用三方合併時不動暫存區：合併成功的留在工作區，衝突的只留衝突狀態', async () => {
  const { repo, git, commit, left, right, read, write } = await setup();
  commit('later', { 'a.txt': LINES.replace('line 2\n', 'LATER\n') });
  write('other.txt', 'staged\n');
  git('add', 'other.txt');
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['a.txt'] }, { left, right, paths: ['gone.txt'] }]));
  assert.equal(git('diff', '--cached', '--name-only', '--diff-filter=u'), 'other.txt', '原本暫存的保留，沒有多出其他檔案');
  assert.equal(read('gone.txt'), 'gone\n', '沒有衝突的照樣還原');
  assert.deepEqual(await repo.conflictedPaths(), ['a.txt']);
  assert.equal(git('ls-files', '-u').split('\n').length, 3, '衝突的三個版本都在，衝突清單才能解決');
});

test('三方合併成功：變更只在工作區', async () => {
  const r = makeRepo();
  const left = r.commit('base', { 'a.txt': LINES });
  const right = r.commit('change', { 'a.txt': LINES.replace('line 10\n', 'CHANGED\n') });
  r.commit('later', { 'a.txt': LINES.replace('line 10\n', 'CHANGED\n').replace('line 8\n', 'NEAR\n') });
  const repo = (await GitRepository.open('git', r.dir))!;
  await repo.revertFiles([{ left, right, paths: ['a.txt'] }]);
  assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), LINES.replace('line 8\n', 'NEAR\n'));
  assert.equal(r.git('diff', '--cached', '--name-only'), '');
});

test('使用者的 diff 設定不影響還原', async () => {
  for (const [key, value] of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.context', '0'], ['diff.srcPrefix', 'x/']]) {
    const { repo, git, left, right, read } = await setup();
    git('config', key, value);
    await repo.revertFiles([{ left, right, paths: ['a.txt'] }]);
    assert.equal(read('a.txt'), LINES, key);
  }
});

test('worktree、split index 與特殊檔名：衝突只寫回衝突的檔案，不留下暫存檔', async () => {
  const name = '中文 "引號"\t[x].txt'.replace(/["\t]/g, process.platform === 'win32' ? '_' : '$&');
  const r = makeRepo();
  const left = r.commit('base', { [name]: LINES, 'other.txt': 'other\n' });
  const right = r.commit('change', { [name]: LINES.replace('line 2\n', 'CHANGED\n') });
  r.commit('later', { [name]: LINES.replace('line 2\n', 'LATER\n') });
  const tree = `${r.dir}-tree`;
  r.git('worktree', 'add', '-q', '--detach', tree);
  const git = (...args: string[]) => r.git('-C', tree, ...args);
  git('update-index', '--split-index');
  writeFileSync(path.join(tree, 'other.txt'), 'staged\n');
  git('add', 'other.txt');
  const repo = (await GitRepository.open('git', tree))!;
  await assert.rejects(repo.revertFiles([{ left, right, paths: [name] }]));
  assert.deepEqual(await repo.conflictedPaths(), [name]);
  assert.equal(git('diff', '--cached', '--name-only', '--diff-filter=u'), 'other.txt');
  assert.deepEqual(readdirSync(git('rev-parse', '--absolute-git-dir')).filter((f) => f.startsWith('branchloft-apply')), []);
  assert.equal(r.git('status', '--porcelain'), '', '主要的工作目錄不受影響');
});

test('還原改名時，原本的名稱已有使用者的新檔：不覆蓋，什麼都不改', async () => {
  const r = makeRepo();
  const left = r.commit('base', { 'a.txt': LINES });
  r.git('mv', 'a.txt', 'b.txt');
  const right = r.commit('rename', { 'b.txt': LINES.replace('line 2\n', 'CHANGED\n') });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'a.txt'), 'mine\n');
  await assert.rejects(repo.revertFiles([{ left, right, paths: ['a.txt', 'b.txt'] }]));
  assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), 'mine\n');
  assert.ok(existsSync(path.join(r.dir, 'b.txt')));
});
