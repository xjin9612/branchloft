// 提交視窗：工作區變更、只提交勾選的內容（含部分 hunk）、捨棄變更
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, promises as fsp, readFileSync, writeFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { buildPatch, findHunks, hunkIds, parseFileDiff, parseStatusV2 } from '../src/git/parsers';
import { GitRepository } from '../src/git/repository';
import { listShelfGroups, shelveAcross, unshelveAcross } from '../src/shelf';
import { setBundleProvider } from '../src/messages';
import { makeRepo } from './helpers';

test('選取內容與 HEAD 相同時說明沒有可提交的變更，保留已暫存版本', async (t) => {
  const { dir, commit, git } = makeRepo();
  const head = commit('base', { a: 'base\n' });
  const repo = (await GitRepository.open('git', dir))!;
  const file = path.join(dir, 'a');
  writeFileSync(file, 'staged\n');
  git('add', 'a');
  writeFileSync(file, 'base\n');
  const submit = () => repo.commitSelected({ full: ['a'], patches: [], message: 'empty' });
  await assert.rejects(submit(), /selected files.*last commit.*nothing to commit/i);
  const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
  setBundleProvider(() => bundle);
  t.after(() => setBundleProvider(() => undefined));
  await assert.rejects(submit(), /所選檔案.*上次提交.*沒有可提交的變更/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', ':a'), 'staged');
  assert.equal(readFileSync(file, 'utf8'), 'base\n');
});

async function submoduleRepo(setting: string) {
  const inner = makeRepo();
  const first = inner.commit('one', { a: 'one\n' });
  const second = inner.commit('two', { a: 'two\n' });
  const { dir, git } = makeRepo();
  const sub = 'lib/sub';
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '--name', 'child', inner.dir, sub);
  if (setting === '.gitmodules') git('config', '-f', '.gitmodules', 'submodule.child.ignore', 'all');
  else if (setting) git('config', setting, 'all');
  git('add', '.gitmodules');
  git('commit', '-qm', 'base');
  const repo = (await GitRepository.open('git', dir))!;
  const stageSub = () => {
    // Git 2.54 起，.gitmodules 的 ignore=all 會讓 git add 略過子模組。
    git('add', '-f', sub);
    assert.equal(git('rev-parse', ':' + sub), git('-C', sub, 'rev-parse', 'HEAD'));
  };
  return { dir, git, repo, sub, first, second, stageSub };
}

for (const [file, key, value, listed, compared] of [
  ['build.log', '', '', true, false],
  ['build.log', 'submodule.child.ignore', 'untracked', false, false],
  ['a', '', '', true, true],
  ['a', 'submodule.child.ignore', 'dirty', false, false],
  ['a', 'diff.ignoreSubmodules', 'all', false, false],
] as const) {
  test('子模組內只有' + (file === 'a' ? '修改檔' : '未追蹤檔') + '：' + (value || '預設'), async () => {
    const { dir, git, repo, sub } = await submoduleRepo('');
    if (key) git('config', key, value);
    writeFileSync(path.join(dir, sub, file), 'changed\n');
    const head = git('rev-parse', 'HEAD');
    assert.deepEqual((await repo.getWorkingChanges()).map((c) => c.path), listed ? [sub] : []);
    assert.equal(await repo.hasChangesIn([sub]), listed);
    assert.equal(await repo.isDirty(), compared);
    assert.deepEqual(await repo.diffWithWorkingTree(head), compared ? [{ path: sub, status: 'M' }] : []);
    assert.equal((await repo.fileDiff(sub)).hunks.length, compared ? 1 : 0);
  });
}

for (const setting of ['', 'submodule.child.ignore', 'diff.ignoreSubmodules', '.gitmodules']) {
  for (const later of [false, true]) {
    test('取回保留子模組版本並套用一般檔 ' + [setting, later], async () => {
      const { dir, git, repo, sub, first, second, stageSub } = await submoduleRepo(setting);
      const file = path.join(dir, 'f');
      writeFileSync(file, 'one\n');
      git('add', 'f');
      git('commit', '-qm', 'file');
      git('-C', sub, 'checkout', '-q', first);
      writeFileSync(file, 'two\n');
      const patch = execFileSync('git', ['diff', '--binary', '--ignore-submodules=none', 'HEAD'], { cwd: dir });
      git('-C', sub, 'checkout', '-q', second);
      writeFileSync(file, 'one\n');
      await repo.importShelf('test', 'test', [patch]);
      if (later) {
        git('-C', sub, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'third');
        stageSub();
      }
      const version = git('-C', sub, 'rev-parse', 'HEAD');
      const take = async (paths: string[]) => (await unshelveAcross((await listShelfGroups([repo]))[0], () => repo, {
        paths: new Map([[repo.root, paths]]), remove: true,
      }))[0];
      const result = await take(['f', sub]);
      assert.equal(readFileSync(file, 'utf8'), 'two\n');
      assert.equal(result.removed, 'kept');
      assert.match(result.skipped![0], /submodule/i);
      assert.deepEqual(result.untouched, [sub]);
      const [rest] = await repo.listShelves();
      assert.equal(git('rev-parse', rest.hash + ':' + sub), first);
      const files = await repo.getUnshelveFiles(rest);
      assert.deepEqual(files.map((f) => f.path), [sub]);
      assert.match(files[0].manual!, /submodule/i);
      assert.match((await repo.unshelve(rest))[0], /submodule/i);
      assert.match((await repo.unshelve(rest, ['lib']))[0], /submodule/i);
      const only = await take(['lib']);
      assert.equal(only.ok, false);
      assert.match(only.error!, /submodule/i);
      assert.equal((await repo.listShelves())[0].hash, rest.hash);
      assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), version);
      assert.equal(git('rev-parse', ':' + sub), version);
    });
  }

  test('還原選取的變更只計入一般檔並列出子模組目標 ' + setting, async () => {
    const { dir, git, repo, sub, first, second, stageSub } = await submoduleRepo(setting);
    const left = git('rev-parse', 'HEAD');
    const file = path.join(dir, 'f');
    writeFileSync(file, 'added\n');
    git('-C', sub, 'checkout', '-q', first);
    git('add', 'f');
    stageSub();
    git('commit', '-qm', 'update');
    const right = git('rev-parse', 'HEAD');
    const result = await repo.revertFiles(setting ? ['f', sub].map((p) => ({ left, right, paths: [p] })) : [{ left, right, paths: ['f', sub] }]);
    assert.equal(result.count, 1);
    assert.ok(result.skipped[0].includes(second));
    assert.equal((await repo.revertFiles([{ left, right, paths: [sub] }])).count, 0);
    assert.ok(!existsSync(file));
    assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), first);
    assert.equal(git('rev-parse', ':' + sub), first);
  });

  test('工作區遵循 ignore，提交與擱置仍列出子模組版本：' + (setting || '預設'), async () => {
    const { git, repo, sub, first, stageSub } = await submoduleRepo(setting);
    const base = git('rev-parse', 'HEAD');
    git('-C', sub, 'checkout', '-q', first);
    const expected = [{ path: sub, status: 'M' }];
    assert.equal(await repo.isDirty(), !setting);
    assert.deepEqual(await repo.diffWithWorkingTree(base), setting ? [] : expected);
    assert.equal(await repo.hasChangesIn([sub]), !setting);
    assert.equal((await repo.rawFileDiff(sub)).includes('Subproject commit'), !setting);
    stageSub();
    git('commit', '-qm', 'update');
    const hash = git('rev-parse', 'HEAD');
    assert.deepEqual(await repo.diffBetween(base, hash), expected);
    assert.deepEqual(await repo.getChangedFiles(hash, [base]), expected);
    const staged = git('commit-tree', base + '^{tree}', '-p', base, '-p', hash, '-m', 'shelf');
    const shelf = { hash: staged, parents: [base, hash] };
    assert.deepEqual(await repo.getShelfFiles(shelf), [{ ...expected[0], stagedOnly: true }]);
    assert.match((await repo.getUnshelveFiles(shelf))[0].manual!, /submodule/i);
    assert.match((await repo.shelfPatch(shelf)).toString(), /Subproject commit/);
  });

  test('提交子模組版本，內容相同時仍提示沒有變更：' + (setting || '預設'), async () => {
    const { git, repo, sub, first, second, stageSub } = await submoduleRepo(setting);
    const submit = () => repo.commitSelected({ full: [sub], patches: [], message: 'sub' });
    git('-C', sub, 'checkout', '-q', first);
    stageSub();
    assert.equal((await submit()).indexError, undefined);
    assert.equal(git('rev-parse', 'HEAD:' + sub), first);
    assert.equal(git('rev-parse', ':' + sub), first);

    git('-C', sub, 'checkout', '-q', second);
    stageSub();
    git('-C', sub, 'checkout', '-q', first);
    const head = git('rev-parse', 'HEAD');
    await assert.rejects(submit(), /nothing to commit/i);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('rev-parse', ':' + sub), second);
  });

  test('上層換成檔案須一併勾選子模組刪除：' + (setting || '預設'), async () => {
    const { dir, git, repo, sub } = await submoduleRepo(setting);
    const head = git('rev-parse', 'HEAD');
    rmSync(path.join(dir, 'lib'), { recursive: true });
    writeFileSync(path.join(dir, 'lib'), 'replacement\n');
    git('add', '-A', 'lib');
    const index = git('ls-files', '-s');
    const pick = { full: ['lib'], patches: [], message: 'replace' };
    await assert.rejects(repo.commitSelected(pick), /Also select the required deletions: lib\/sub/);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('ls-files', '-s'), index);
    assert.equal(readFileSync(path.join(dir, 'lib'), 'utf8'), 'replacement\n');
    assert.equal((await repo.commitSelected({ ...pick, removed: [sub] })).indexError, undefined);
    assert.equal(git('show', 'HEAD:lib'), 'replacement');
  });
}

test('採用對方的子模組版本不能把目前的版本標記為已解決', async () => {
  const { dir, git, repo, sub, first, second } = await submoduleRepo('');
  execFileSync('git', ['update-index', '--index-info'], {
    cwd: dir,
    input: `0 ${'0'.repeat(second.length)}\t${sub}\n160000 ${second} 2\t${sub}\n160000 ${first} 3\t${sub}\n`,
  });
  const before = git('ls-files', '-u');
  await assert.rejects(repo.acceptConflictSide([sub], 'theirs'), (e: Error) => e.message.includes(first));
  assert.equal(git('ls-files', '-u'), before);
  assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), second);
  await repo.acceptConflictSide([sub], 'ours');
  assert.equal(git('ls-files', '-u'), '');
  assert.equal(git('rev-parse', ':' + sub), second);
});

const moduleChanges = ['新增', '改名', '刪除', '版本已暫存', '版本沒暫存'] as const;

async function moduleChange(kind: typeof moduleChanges[number], files: Record<string, string> = {}) {
  const inner = makeRepo();
  const first = inner.commit('one');
  const second = inner.commit('two');
  const { dir, git, commit } = makeRepo();
  commit('base', { f: 'base\n', ...files });
  if ('sub' in files) git('rm', '-q', 'sub');
  const sub = 'sub';
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '--name', 'child', inner.dir, sub);
  if (kind !== '新增') git('commit', '-qm', 'add');
  if (kind === '改名') git('mv', sub, 'lib');
  if (kind === '刪除') git('rm', '-q', sub);
  if (kind.startsWith('版本')) git('-C', sub, 'checkout', '-q', first);
  if (kind === '版本已暫存') git('add', sub);
  writeFileSync(path.join(dir, 'f'), 'edited\n');
  const repo = (await GitRepository.open('git', dir))!;
  const paths = (await repo.getWorkingChanges()).flatMap((c) => c.oldPath ? [c.path, c.oldPath] : [c.path]);
  const state = () => [git('ls-files', '-s'), git('status', '--porcelain'), readFileSync(path.join(dir, 'f'), 'utf8')];
  const take = async (selected: string[]) => (await unshelveAcross((await listShelfGroups([repo]))[0], () => repo, {
    paths: new Map([[repo.root, selected]]), remove: true,
  }))[0];
  return { dir, git, repo, first, second, paths, state, take };
}

for (const kind of moduleChanges) {
  test('子模組反向套用 ' + kind, async () => {
    const { git, repo, paths, state, second } = await moduleChange(kind);
    const left = git('rev-parse', 'HEAD');
    git('commit', '-qam', 'change');
    const right = git('rev-parse', 'HEAD');
    const index = state()[0];
    const result = await repo.revertFiles(paths.map((p) => ({ left, right, paths: [p] })));
    assert.deepEqual(state(), [index, 'M f', 'base\n']);
    assert.equal(result.count, 1);
    assert.ok(result.skipped.some((s) => s.includes(kind.startsWith('版本') ? second : '.gitmodules')));
  });
}

for (const keepChanges of [false, true]) {
  for (const kind of ['新增', '改名', '刪除'] as const) {
    test('擱置拒絕子模組結構變更 ' + kind + ' keep=' + keepChanges, async () => {
      const { git, repo, paths, state } = await moduleChange(kind);
      git('config', 'submodule.child.ignore', 'all');
      const before = state();
      const run = (selection: string[]) => shelveAcross([{ repo, paths: selection }], 'blocked', { keepChanges });
      await assert.rejects(run(paths), (e: Error) => /submodule.*commit/i.test(e.message)
        && paths.filter((p) => p !== 'f').every((p) => e.message.includes(p)));
      await assert.rejects(run(['.gitmodules', 'f']), /submodule.*\.gitmodules/i);
      assert.deepEqual(state(), before);
      assert.equal(git('stash', 'list'), '');
      assert.deepEqual(await repo.listShelves(), []);
      const result = await run(['f']);
      if (keepChanges) await repo.dropShelf(result.id);
      else await repo.unshelve((await repo.listShelves())[0]);
      assert.deepEqual(state(), before);
    });
  }

  test('擱置略過子模組版本，保留暫存與工作區並取回獨立設定 keep=' + keepChanges, async () => {
    const { repo, git, state, take } = await moduleChange('版本已暫存');
    git('-C', 'sub', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'third');
    git('config', '-f', '.gitmodules', 'submodule.child.branch', 'dev');
    const before = state();
    const version = git('-C', 'sub', 'rev-parse', 'HEAD');
    await assert.rejects(repo.shelve('s', 'test', ['sub'], keepChanges), /submodule/i);
    await assert.rejects(shelveAcross([{ repo, paths: ['sub'] }], 'only', { keepChanges }), /submodule/i);
    const result = await shelveAcross([{ repo, paths: ['f', '.gitmodules', 'sub'] }], 'mixed', { keepChanges });
    assert.match(result.skipped.join(), /Skipped.*sub/);
    assert.equal(state()[0], before[0]);
    assert.equal(git('-C', 'sub', 'rev-parse', 'HEAD'), version);
    const [shelf] = await repo.listShelves();
    assert.deepEqual((await repo.getShelfFiles(shelf)).map((f) => f.path).sort(), ['.gitmodules', 'f']);
    if (!keepChanges) assert.equal((await take(['f', '.gitmodules'])).removed, 'dropped');
    assert.deepEqual(state(), before);
    assert.equal(git('config', '-f', '.gitmodules', 'submodule.child.branch'), 'dev');
  });
}

for (const kind of ['一般檔改為子模組', '子模組改為一般檔', '子模組改為目錄', '新增子模組後取消暫存'] as const) {
  test('擱置拒絕' + kind + '，保留索引和工作區', async () => {
    const { repo, dir, git, state } = await moduleChange(kind.startsWith('子模組') ? '刪除' : '新增',
      kind === '一般檔改為子模組' ? { sub: 'plain' } : {});
    const sub = path.join(dir, 'sub');
    let item = 'sub';
    if (kind === '子模組改為一般檔') {
      writeFileSync(sub, 'staged');
      git('add', 'sub');
      writeFileSync(sub, 'unstaged');
    } else if (kind === '子模組改為目錄') {
      mkdirSync(sub);
      item = 'sub/file';
      writeFileSync(path.join(dir, item), 'file');
      git('add', item);
    } else if (kind === '新增子模組後取消暫存') {
      git('restore', '--staged', 'sub');
      item = 'sub/';
    }
    const before = state();
    for (const keep of [false, true]) {
      await assert.rejects(repo.shelve('s', 'test', ['f', item], keep), /submodule.*commit/i);
      await assert.rejects(repo.shelve('s', 'test', ['f', '.gitmodules'], keep), /submodule.*commit/i);
      assert.deepEqual(state(), before);
      assert.equal(git('stash', 'list'), '');
      assert.deepEqual(await repo.listShelves(), []);
      if (kind === '子模組改為一般檔') assert.equal(readFileSync(sub, 'utf8'), 'unstaged');
    }
  });
}

for (const kind of ['repo', '沒有提交的 repo', 'worktree']) {
  test('擱置略過巢狀 ' + kind + '，不影響設定與一般檔', async () => {
    const { git, dir, repo } = await submoduleRepo('');
    const nested = 'dir/emb';
    if (kind === 'worktree') git('worktree', 'add', '-q', '--detach', nested);
    else git('init', '-q', nested);
    const file = path.join(dir, nested, 'inner');
    writeFileSync(file, 'inner');
    if (kind === 'repo') {
      git('-C', nested, 'add', 'inner');
      git('-C', nested, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'inner');
    }
    const before = git('-C', nested, 'status', '--porcelain');
    git('config', '-f', '.gitmodules', 'submodule.child.branch', 'dev');
    writeFileSync(path.join(dir, 'dir/f'), 'edit');
    const paths = (await repo.getWorkingChanges()).map((c) => c.path);
    assert.ok(paths.includes(nested + '/'));
    for (const keepChanges of [false, true]) {
      const run = (paths: string[]) => shelveAcross([{ repo, paths }], 'mixed', { keepChanges });
      await assert.rejects(run([nested + '/']), /nested repo/i);
      assert.deepEqual(await repo.listShelves(), []);
      const result = await run(paths);
      assert.match(result.skipped.join(), /dir\/emb.*nested repo/i);
      assert.doesNotMatch(result.skipped.join(), /submodule|commit/i);
      const [shelf] = await repo.listShelves();
      assert.deepEqual((await repo.getUnshelveFiles(shelf)).filter((f) => !f.manual).map((f) => f.path).sort(), ['.gitmodules', 'dir/f']);
      if (!keepChanges) assert.deepEqual(await repo.unshelve(shelf), []);
      await repo.dropShelf(result.id);
      assert.equal(git('config', '-f', '.gitmodules', 'submodule.child.branch'), 'dev');
      assert.equal(readFileSync(path.join(dir, 'dir/f'), 'utf8'), 'edit');
      assert.equal(readFileSync(file, 'utf8'), 'inner');
      assert.equal(git('-C', nested, 'status', '--porcelain'), before);
    }
  });
}

for (const source of ['工作區', '索引']) {
  test('巢狀 repo 仍登記在' + source + '的 .gitmodules，拒絕擱置', async () => {
    const { dir, repo, git, state } = await moduleChange('新增');
    git('restore', '--staged', 'sub');
    if (source === '工作區') git('restore', '--staged', '.gitmodules');
    else writeFileSync(path.join(dir, '.gitmodules'), '');
    const before = state();
    for (const p of ['sub/', '.gitmodules']) {
      await assert.rejects(repo.shelve('s', 'test', ['f', p]), /submodule.*commit/i);
      assert.deepEqual(state(), before);
    }
    writeFileSync(path.join(dir, '.git/info/exclude'), 'sub/\n');
    assert.ok(!(await repo.getWorkingChanges()).some((c) => c.path === 'sub/'));
    await assert.rejects(repo.shelve('s', 'test', ['f', '.gitmodules']), /submodule.*commit/i);
  });
}

for (const ignored of [false, true]) test('取回只留下巢狀 repo 內的檔案，其他設定與同層檔案照常取回 ignored=' + ignored, async () => {
  const { dir, git, repo } = await submoduleRepo('');
  const inside = 'lib/emb/inside';
  mkdirSync(path.join(dir, 'lib/emb'));
  writeFileSync(path.join(dir, inside), 'inner');
  writeFileSync(path.join(dir, 'lib/f'), 'ordinary');
  git('config', '-f', '.gitmodules', 'submodule.child.branch', 'dev');
  const paths = ['.gitmodules', inside, 'lib/f'];
  await repo.shelve('s', 'test', paths);
  if (ignored) writeFileSync(path.join(dir, '.git/info/exclude'), 'lib/emb/\n');
  git('init', '-q', 'lib/emb');
  writeFileSync(path.join(dir, 'lib/emb/y'), 'untracked');
  const [group] = await listShelfGroups([repo]);
  const files = await repo.getUnshelveFiles(group.entries[0].shelf);
  assert.deepEqual(files.filter((f) => f.manual).map((f) => f.path), [inside]);
  assert.match(files.find((f) => f.path === inside)!.manual!, /nested repo/i);
  const [result] = await unshelveAcross(group, () => repo, { paths: new Map([[repo.root, paths]]), remove: true });
  assert.equal(result.removed, 'kept');
  assert.deepEqual(result.untouched, [inside]);
  assert.equal(git('config', '-f', '.gitmodules', 'submodule.child.branch'), 'dev');
  assert.equal(readFileSync(path.join(dir, 'lib/f'), 'utf8'), 'ordinary');
  assert.equal(existsSync(path.join(dir, inside)), false);
  assert.equal(git('show', (await repo.listShelves())[0].hash + '^3:' + inside), 'inner');
});

test('未追蹤檔名含 160000 與 tab 不會誤擋其他檔案', { skip: process.platform === 'win32' }, async () => {
  const { dir, git, commit } = makeRepo();
  commit('base', { f: 'base' });
  const name = '160000 note\tf';
  writeFileSync(path.join(dir, name), 'text');
  writeFileSync(path.join(dir, 'f'), 'edit');
  const repo = (await GitRepository.open('git', dir))!;
  await repo.shelve('s', 'test', ['f', name]);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(await repo.unshelve((await repo.listShelves())[0]), []);
  assert.equal(readFileSync(path.join(dir, name), 'utf8'), 'text');
  assert.equal(readFileSync(path.join(dir, 'f'), 'utf8'), 'edit');
});

test('略過子模組後自行切換版本，取回一般檔保留使用者的新選擇', async () => {
  const { git, repo, take, paths, second, first } = await moduleChange('版本已暫存');
  git('-C', 'sub', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'third');
  const third = git('-C', 'sub', 'rev-parse', 'HEAD');
  const result = await shelveAcross([{ repo, paths }], 'mixed');
  assert.match(result.skipped.join(), /Skipped.*sub/);
  assert.equal(git('-C', 'sub', 'rev-parse', 'HEAD'), third);
  git('-C', 'sub', 'checkout', '-q', second);
  assert.equal((await take(['f'])).removed, 'dropped');
  assert.equal(git('-C', 'sub', 'rev-parse', 'HEAD'), second);
  assert.equal(git('rev-parse', ':sub'), first);
});

test('稀疏簽出省略子模組時仍可擱置 .gitmodules 設定', async () => {
  const { git, repo, sub, second } = await submoduleRepo('');
  git('submodule', 'deinit', '-f', '--', sub);
  git('sparse-checkout', 'set', '--cone', 'other');
  git('config', '-f', '.gitmodules', 'submodule.child.branch', 'dev');
  assert.equal(git('ls-files', '-t', sub), 'S ' + sub);
  await repo.shelve('s', 'settings', ['.gitmodules']);
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getShelfFiles(shelf)).map((f) => f.path), ['.gitmodules']);
  assert.equal(git('config', '--blob', shelf.hash + ':.gitmodules', 'submodule.child.branch'), 'dev');
  assert.equal(git('rev-parse', ':' + sub), second);
  assert.equal(git('status', '--porcelain'), '');
});

test('擱置後改用稀疏簽出，仍可取回 .gitmodules 設定', async () => {
  const { dir, git, repo, sub } = await submoduleRepo('');
  git('config', '-f', '.gitmodules', 'submodule.child.branch', 'dev');
  await repo.shelve('s', 'settings', ['.gitmodules']);
  git('submodule', 'deinit', '-f', '--', sub);
  git('sparse-checkout', 'set', '--cone', '--sparse-index', 'other');
  const before = git('ls-files', '-t', '-s');
  const [group] = await listShelfGroups([repo]);
  const [file] = await repo.getUnshelveFiles(group.entries[0].shelf);
  assert.equal(file.manual, undefined);
  const [result] = await unshelveAcross(group, () => repo, { paths: new Map([[repo.root, [file.path]]]), remove: true });
  assert.equal(result.removed, 'dropped');
  assert.equal(git('config', '-f', '.gitmodules', 'submodule.child.branch'), 'dev');
  assert.equal(git('ls-files', '-t', '-s'), before);
  assert.ok(!existsSync(path.join(dir, sub)));
});

test('擱置子模組上下層與部分設定前先檢查所有 repo', async (t) => {
  const a = await moduleChange('版本沒暫存');
  const b = await submoduleRepo('submodule.child.ignore');
  rmSync(path.join(b.dir, b.sub), { recursive: true });
  const start = t.mock.method(a.repo, 'shelve');
  await assert.rejects(shelveAcross([{ repo: a.repo, paths: ['f'] }, {
    repo: b.repo, paths: ['lib', 'lib/sub/x'], partials: [{ path: '.gitmodules', patch: Buffer.alloc(0) }],
  }], 'both'), (e: Error) => e.message.includes('lib/sub/x') && e.message.includes('.gitmodules') && /\blib,/.test(e.message));
  assert.equal(start.mock.callCount(), 0);
  await assert.rejects(b.repo.shelve('s', 'test', [], false, [{ path: '.gitmodules', patch: Buffer.alloc(0) }]), /submodule.*\.gitmodules/i);
});

test('擱置子模組拒絕與略過都有繁中', async (t) => {
  const a = await moduleChange('改名');
  const b = await moduleChange('版本沒暫存');
  const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
  setBundleProvider(() => bundle);
  t.after(() => setBundleProvider(() => undefined));
  await assert.rejects(a.repo.shelve('s', 'test', a.paths), /子模組.*提交/);
  const result = await shelveAcross([{ repo: b.repo, paths: b.paths }], 'test');
  assert.match(result.skipped.join(), /略過.*子模組/);
  b.git('init', '-q', 'emb');
  await assert.rejects(b.repo.shelve('s', 'only', ['emb/']), /略過.*巢狀儲存庫/);
});

test('舊擱置子模組換成目錄，保留設定和子檔，只取回一般檔', async () => {
  const { git, repo, dir, take } = await moduleChange('刪除');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'sub/x'), 'vendor');
  git('add', '-A');
  const index = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-m', 'index');
  const hash = git('commit-tree', git('write-tree'), '-p', 'HEAD', '-p', index, '-m', 'shelf:old old');
  git('update-ref', 'refs/branchloft/shelf/old', hash);
  git('restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
  const before = git('ls-files', '-s', 'sub', '.gitmodules');
  const files = await repo.getUnshelveFiles((await repo.listShelves())[0]);
  assert.deepEqual(files.filter((f) => !f.manual).map((f) => f.path), ['f']);
  assert.equal((await take(files.map((f) => f.path))).removed, 'kept');
  assert.equal(readFileSync(path.join(dir, 'f'), 'utf8'), 'edited\n');
  assert.equal(git('ls-files', '-s', 'sub', '.gitmodules'), before);
  assert.equal(git('show', (await repo.listShelves())[0].hash + ':sub/x'), 'vendor');
});

test('取回時子模組占住舊擱置的一般檔路徑，只保留受阻項目', async () => {
  const { repo, git, dir, take } = await moduleChange('新增');
  const inner = git('config', '-f', '.gitmodules', 'submodule.child.url');
  git('rm', '-q', '-f', 'sub');
  mkdirSync(path.join(dir, 'sub'), { recursive: true });
  writeFileSync(path.join(dir, 'sub/x'), 'new');
  await repo.shelve('s', 'test', ['sub/x', 'f']);
  git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', '--force', '--name', 'child', inner, 'sub');
  const [shelf] = await repo.listShelves();
  assert.deepEqual((await repo.getUnshelveFiles(shelf)).filter((f) => !f.manual).map((f) => f.path), ['f']);
  const result = await take(['f', 'sub/x']);
  assert.equal(result.removed, 'kept');
  assert.equal(readFileSync(path.join(dir, 'f'), 'utf8'), 'edited\n');
  assert.ok(!existsSync(path.join(dir, 'sub/x')));
  assert.equal(git('show', (await repo.listShelves())[0].hash + '^3:sub/x'), 'new');
});

for (const setting of ['', 'submodule.child.ignore', 'diff.ignoreSubmodules', '.gitmodules']) {
  test('捨棄子模組與一般檔案，還原暫存版本並提示手動切換 ' + setting, async () => {
    const { dir, git, repo, sub, first, second, stageSub } = await submoduleRepo(setting);
    git('-C', sub, 'checkout', '-q', first);
    stageSub();
    git('config', 'submodule.recurse', 'true');
    const local = path.join(dir, sub, 'a');
    writeFileSync(local, 'local edit\n');
    const modules = path.join(dir, '.gitmodules');
    const original = readFileSync(modules);
    writeFileSync(modules, Buffer.concat([original, Buffer.from('# edit\n')]));
    const hints = await repo.rollback(['.gitmodules', sub].map((path) => ({ kind: 'changed', status: 'M', path })));
    assert.deepEqual(readFileSync(modules), original);
    assert.equal(readFileSync(local, 'utf8'), 'local edit\n');
    assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), first);
    assert.equal(git('rev-parse', ':' + sub), second);
    assert.equal(hints.length, 1);
    assert.ok(hints[0].includes(sub) && hints[0].includes(second));
    assert.doesNotMatch(hints[0], /skipped/i);
  });
}

test('捨棄子模組未暫存的版本差異，繁中提示手動切換', async (t) => {
  const { git, repo, sub, first, second } = await submoduleRepo('');
  git('-C', sub, 'checkout', '-q', first);
  const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
  setBundleProvider(() => bundle);
  t.after(() => setBundleProvider(() => undefined));
  const [hint] = await repo.rollback(await repo.getWorkingChanges());
  assert.match(hint, /手動切換/);
  assert.doesNotMatch(hint, /略過/);
  assert.ok(hint.includes(sub) && hint.includes(second));
  assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), first);
});

test('捨棄子模組已暫存版本，工作區已在目標版本時不因內部修改提示切換', async () => {
  const { dir, git, repo, sub, first, second } = await submoduleRepo('');
  git('-C', sub, 'checkout', '-q', first);
  git('add', sub);
  git('-C', sub, 'checkout', '-q', second);
  writeFileSync(path.join(dir, sub, 'a'), 'local\n');
  const hints = await repo.rollback([{ path: sub, kind: 'changed', status: 'M' }]);
  assert.equal(git('rev-parse', ':' + sub), second);
  assert.equal(readFileSync(path.join(dir, sub, 'a'), 'utf8'), 'local\n');
  assert.deepEqual(hints, []);
});

test('捨棄子模組已暫存刪除，恢復 gitlink，未初始化不提示切換', async () => {
  const { git, repo, sub, second } = await submoduleRepo('');
  git('rm', '-q', sub);
  const modules = git('show', ':.gitmodules');
  const hints = await repo.rollback((await repo.getWorkingChanges()).filter((c) => c.path === sub));
  assert.equal(git('rev-parse', ':' + sub), second);
  assert.equal(git('status', '--porcelain', '--', sub), '');
  assert.equal(git('show', ':.gitmodules'), modules);
  assert.deepEqual(hints, []);
});

test('捨棄子模組已暫存新增，只移出索引並保留資料夾', async () => {
  const inner = makeRepo();
  const version = inner.commit('inner', { a: 'content\n' });
  const { dir, git, commit } = makeRepo();
  commit('base');
  // 子模組初次簽出不會沿用上層 repo 的 core.autocrlf。
  git('-c', 'protocol.file.allow=always', '-c', 'core.autocrlf=false', 'submodule', 'add', '-q', inner.dir, 'sub');
  const repo = (await GitRepository.open('git', dir))!;
  const hints = await repo.rollback((await repo.getWorkingChanges()).filter((c) => c.path === 'sub'));
  assert.equal(git('ls-files', '--', 'sub'), '');
  assert.equal(git('-C', 'sub', 'rev-parse', 'HEAD'), version);
  assert.equal(readFileSync(path.join(dir, 'sub/a'), 'utf8'), 'content\n');
  assert.deepEqual(hints, []);
});

test('捨棄子模組改名，還原原路徑的索引並保留新路徑的工作目錄', async () => {
  const { dir, git, repo, sub, second } = await submoduleRepo('');
  git('mv', sub, 'lib/moved');
  const local = path.join(dir, 'lib/moved/a');
  const before = readFileSync(local);
  const hints = await repo.rollback((await repo.getWorkingChanges()).filter((c) => c.path !== '.gitmodules'));
  assert.equal(git('rev-parse', ':' + sub), second);
  assert.equal(git('ls-files', 'lib/moved'), '');
  assert.deepEqual(readFileSync(local), before);
  assert.deepEqual(hints, []);
});

test('捨棄子模組改名，目的端另有版本時保留暫存與工作區', async () => {
  const { git, repo, sub, first } = await submoduleRepo('');
  git('mv', sub, 'lib/moved');
  git('-C', 'lib/moved', 'checkout', '-q', first);
  const index = git('ls-files', '-s');
  await assert.rejects(repo.rollback(await repo.getWorkingChanges()), /lib\/moved/);
  assert.equal(git('ls-files', '-s'), index);
  assert.equal(git('-C', 'lib/moved', 'rev-parse', 'HEAD'), first);
});

test('捨棄子模組後刪除改名檔失敗，列出完成的路徑', async (t) => {
  const { dir, git, repo, sub, first, second } = await submoduleRepo('');
  writeFileSync(path.join(dir, 'old'), 'content\n');
  git('add', 'old');
  git('commit', '-qm', 'file');
  git('mv', 'old', 'new');
  git('-C', sub, 'checkout', '-q', first);
  git('add', sub);
  const rm = fsp.rm;
  t.mock.method(fsp, 'rm', async (file: string, opts: object) => {
    if (file === path.join(repo.root, 'new')) throw new Error('remove failed');
    return rm(file, opts);
  });
  await assert.rejects(repo.rollback(await repo.getWorkingChanges()), (e: Error) =>
    e.message.includes('partially completed') && e.message.includes(sub) && e.message.includes('Unstaged: new') && e.message.includes('remove failed'));
  assert.equal(git('rev-parse', ':' + sub), second);
  assert.equal(git('-C', sub, 'rev-parse', 'HEAD'), first);
});

test('pre-commit 沒有輸出且結束碼為 1 時保留原錯誤與所有版本', async () => {
  const { dir, commit, git } = makeRepo();
  const head = commit('base', { a: 'base\n' });
  const repo = (await GitRepository.open('git', dir))!;
  const file = path.join(dir, 'a');
  writeFileSync(file, 'staged\n');
  git('add', 'a');
  writeFileSync(file, 'work\n');
  git('config', 'core.hooksPath', '.git/hooks');
  mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(repo.commitSelected({ full: ['a'], patches: [], message: 'hook' }), /git commit .*exited with code 1/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', ':a'), 'staged');
  assert.equal(readFileSync(file, 'utf8'), 'work\n');
});

test('parseStatusV2：一般、rename、衝突、未追蹤、忽略', () => {
  const text = [
    '1 .M N... 100644 100644 100644 aaa bbb src/a b.ts',
    '1 A. N... 000000 100644 100644 000 ccc new.ts',
    '1 .D N... 100644 100644 000000 ddd ddd gone.ts',
    '2 R. N... 100644 100644 100644 eee eee R100 docs/new.md',
    'docs/old.md',
    'u UU N... 100644 100644 100644 100644 f1 f2 f3 conflict.txt',
    '? notes.txt',
    '! dist/',
    '',
  ].join('\0');
  assert.deepEqual(parseStatusV2(text), [
    { path: 'src/a b.ts', status: 'M', kind: 'changed' },
    { path: 'new.ts', status: 'A', kind: 'changed' },
    { path: 'gone.ts', status: 'D', kind: 'changed' },
    { path: 'docs/new.md', oldPath: 'docs/old.md', status: 'R', kind: 'changed' },
    { path: 'conflict.txt', status: 'U', kind: 'conflict', version: '100644 100644 100644 100644 f1 f2 f3', conflict: 'both-modified' },
    { path: 'notes.txt', status: 'A', kind: 'untracked' },
    { path: 'dist/', status: 'X', kind: 'ignored' },
  ]);
});

test('commitSelected：只提交勾選的檔案，不影響其他已暫存的檔案', async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': '1\n', 'b.txt': '1\n', 'old.txt': 'x\n', '.gitignore': 'dist/\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'a.txt'), '2\n');
  writeFileSync(path.join(r.dir, 'b.txt'), '2\n');
  r.git('add', 'b.txt'); // 使用者在內建原始檔控制暫存了 b
  writeFileSync(path.join(r.dir, 'new.txt'), 'n\n');
  r.git('mv', 'old.txt', 'renamed.txt');
  mkdirSync(path.join(r.dir, 'dist'));
  writeFileSync(path.join(r.dir, 'dist', 'x.js'), '');

  const changes = await repo.getWorkingChanges(true);
  assert.deepEqual(
    changes.map((c) => `${c.kind}:${c.status}:${c.path}${c.oldPath ? `<${c.oldPath}` : ''}`).sort(),
    ['changed:M:a.txt', 'changed:M:b.txt', 'changed:R:renamed.txt<old.txt', 'ignored:X:dist/', 'untracked:A:new.txt'],
  );

  await repo.commitSelected({ full: ['a.txt', 'new.txt', 'renamed.txt', 'old.txt'], patches: [], message: 'pick some' });
  assert.equal(r.git('log', '-1', '--format=%s'), 'pick some');
  assert.deepEqual(r.git('show', '--name-status', '--format=', 'HEAD').split('\n').sort(), ['A\tnew.txt', 'M\ta.txt', 'R100\told.txt\trenamed.txt']);
  // b 仍維持使用者暫存的狀態，沒有被提交
  assert.equal(r.git('diff', '--cached', '--name-only'), 'b.txt');
  assert.equal(r.git('status', '--porcelain', '--', 'a.txt', 'new.txt'), '');

  // amend：只改訊息
  await repo.commitSelected({ full: [], patches: [], message: 'pick some (amended)', amend: true });
  assert.equal(r.git('log', '-1', '--format=%s'), 'pick some (amended)');
  assert.equal(r.git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(await repo.lastCommitMessage(), 'pick some (amended)');
});

test('切換 diff.suppressBlankEmpty 不讓含空行的已選段落失效', async () => {
  const { dir, git, commit } = makeRepo();
  commit('base', { f: 'first\n\nlast\n' });
  writeFileSync(path.join(dir, 'f'), 'edit\n\nlast\n');
  const repo = (await GitRepository.open('git', dir))!;
  git('config', 'diff.suppressBlankEmpty', 'false');
  const selected = new Set(hunkIds(await repo.fileDiff('f')));
  git('config', 'diff.suppressBlankEmpty', 'true');
  const result = findHunks(await repo.fileDiff('f'), selected);
  assert.equal(result.missing, 0);
  assert.equal(result.chosen.length, 1);
});

test('commitSelected：逐段（hunk）提交，剩下的變更留在工作區', async () => {
  const r = makeRepo();
  r.git('config', 'diff.interHunkContext', '60');
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  r.commit('init', { 'f.txt': `${lines.join('\n')}\n` });
  const repo = (await GitRepository.open('git', r.dir))!;
  const changed = [...lines];
  changed[1] = 'line 2 CHANGED';
  changed[27] = 'line 28 CHANGED';
  writeFileSync(path.join(r.dir, 'f.txt'), `${changed.join('\n')}\n`);
  const diff = await repo.fileDiff('f.txt');
  assert.equal(diff.hunks.length, 2);
  const patch = buildPatch(diff.header, diff.hunks, new Set([1]))!;
  await repo.commitSelected({ full: [], patches: [{ path: 'f.txt', patch: Buffer.from(patch, 'latin1') }], message: 'second hunk only' });
  const committed = r.git('show', 'HEAD:f.txt');
  assert.match(committed, /line 28 CHANGED/);
  assert.doesNotMatch(committed, /line 2 CHANGED/);
  // 工作區保留兩處修改；未提交的那一段仍是變更
  assert.match(readFileSync(path.join(r.dir, 'f.txt'), 'utf8'), /line 2 CHANGED/);
  assert.match(r.git('diff', 'HEAD', '--', 'f.txt'), /line 2 CHANGED/);
  assert.doesNotMatch(r.git('diff', 'HEAD', '--', 'f.txt'), /line 28/);
});

test('rollback：還原修改、刪除與 rename；新增的檔案移出 index 但保留', async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': '1\n', 'gone.txt': 'g\n', 'old.txt': 'o\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'a.txt'), '2\n');
  rmSync(path.join(r.dir, 'gone.txt'));
  r.git('mv', 'old.txt', 'new.txt');
  writeFileSync(path.join(r.dir, 'added.txt'), 'x');
  r.git('add', 'added.txt');
  const changes = (await repo.getWorkingChanges()).filter((c) => c.kind === 'changed');
  await repo.rollback(changes);
  assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), '1\n');
  assert.equal(readFileSync(path.join(r.dir, 'gone.txt'), 'utf8'), 'g\n');
  assert.equal(readFileSync(path.join(r.dir, 'old.txt'), 'utf8'), 'o\n');
  assert.equal(r.git('status', '--porcelain'), '?? added.txt');
});

test('commitSelected：檔名中的 [ ] : 當作字面名稱，不會帶入其他檔案', async () => {
  const r = makeRepo();
  r.commit('init', { 'pages/[id].tsx': 'a\n', 'pages/i.tsx': 'b\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'pages/[id].tsx'), 'a2\n');
  writeFileSync(path.join(r.dir, 'pages/i.tsx'), 'b2\n');
  await repo.commitSelected({ full: ['pages/[id].tsx'], patches: [], message: 'only id' });
  assert.equal(r.git('show', '--name-only', '--format=', 'HEAD'), 'pages/[id].tsx');
  await assert.rejects(repo.commitSelected({ full: ['../x'], patches: [], message: 'bad' }));
});

test('commitSelected：保留 # 開頭的訊息行；merge 進行中拒絕部分提交', async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': '1\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'a.txt'), '2\n');
  await repo.commitSelected({ full: ['a.txt'], patches: [], message: '#123 fix crash\n\nbody' });
  assert.equal(r.git('log', '-1', '--format=%B').trim(), '#123 fix crash\n\nbody');

  r.git('checkout', '-q', '-b', 'feat');
  r.commit('feat', { 'b.txt': 'feat\n' });
  r.git('checkout', '-q', '-');
  r.commit('main', { 'c.txt': 'main\n' });
  r.git('merge', '--no-commit', '--no-ff', 'feat');
  writeFileSync(path.join(r.dir, 'a.txt'), '3\n');
  await assert.rejects(repo.commitSelected({ full: ['a.txt'], patches: [], message: 'partial' }), /merge is in progress/);
});

test('commitSelected：非 UTF-8（Big5）內容的逐段提交不會被改壞', async () => {
  const r = makeRepo();
  const big5 = Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]);
  const base = Buffer.concat(Array.from({ length: 20 }, (_, i) => Buffer.from(`line ${i}\n`)));
  writeFileSync(path.join(r.dir, 'b.txt'), base);
  r.git('add', 'b.txt');
  r.git('commit', '-q', '-m', 'init');
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'b.txt'), Buffer.concat([big5, Buffer.from('\n'), base]));
  r.git('config', 'diff.mnemonicPrefix', 'true');
  const raw = (await repo.rawFileDiff('b.txt')).toString('latin1');
  const bytes = parseFileDiff(raw);
  const patch = buildPatch(bytes.header, bytes.hunks, new Set([0]))!;
  await repo.commitSelected({ full: [], patches: [{ path: 'b.txt', patch: Buffer.from(patch, 'latin1') }], message: 'big5' });
  const shown = execFileSync('git', ['show', 'HEAD:b.txt'], { cwd: r.dir });
  assert.deepEqual(shown.subarray(0, 4), big5);
  // 真正的 index 已與新的 HEAD 一致（沒有殘留反向的暫存）
  assert.equal(r.git('diff', '--cached', '--name-only'), '');
});

test('rollback：intent-to-add 的檔案不會被刪除', async () => {
  const r = makeRepo();
  r.commit('init', { 'a.txt': '1\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'n.txt'), 'new\n');
  r.git('add', '-N', 'n.txt');
  const changes = await repo.getWorkingChanges();
  const n = changes.find((c) => c.path === 'n.txt')!;
  assert.equal(n.status, 'A');
  await repo.rollback([n]);
  assert.ok(existsSync(path.join(r.dir, 'n.txt')));
});

test('逐段提交：同一檔案只在暫存區的內容保留，與提交的段落合併', async () => {
  const r = makeRepo();
  const text = (changes: Record<number, string>) => `${Array.from({ length: 30 }, (_, i) => changes[i + 1] ?? `line ${i + 1}`).join('\n')}\n`;
  r.commit('init', { 'f.txt': text({}) });
  const repo = (await GitRepository.open('git', r.dir))!;
  const file = path.join(r.dir, 'f.txt');
  const commitHunk = async (i: number) => {
    const d = await repo.fileDiff('f.txt');
    await repo.commitSelected({ full: [], patches: [{ path: 'f.txt', patch: Buffer.from(buildPatch(d.header, d.hunks, new Set([i]))!, 'latin1') }], message: 'part' });
  };
  const index = () => `${r.git('show', ':f.txt')}\n`;
  writeFileSync(file, text({ 2: 'STAGED' }));
  r.git('add', 'f.txt');
  writeFileSync(file, text({ 2: 'WORKING', 28: 'LATER' }));
  await commitHunk(1);
  assert.equal(`${r.git('show', 'HEAD:f.txt')}\n`, text({ 28: 'LATER' }));
  assert.equal(index(), text({ 2: 'STAGED', 28: 'LATER' }));
  // 兩段都暫存過、又都改過，只提交其中一段：另一段暫存的版本保留
  writeFileSync(file, text({ 2: 'STAGED', 10: 'STAGED TOO', 28: 'LATER' }));
  r.git('add', 'f.txt');
  writeFileSync(file, text({ 2: 'WORKING', 10: 'WORKING TOO', 28: 'LATER' }));
  await commitHunk(1);
  assert.equal(`${r.git('show', 'HEAD:f.txt')}\n`, text({ 10: 'WORKING TOO', 28: 'LATER' }));
  assert.equal(index(), text({ 2: 'STAGED', 10: 'WORKING TOO', 28: 'LATER' }));
  // 提交的就是暫存過的那一段：以提交的內容為準
  await commitHunk(0);
  assert.equal(index(), text({ 2: 'WORKING', 10: 'WORKING TOO', 28: 'LATER' }));
  assert.equal(r.git('status', '--porcelain'), '');
});

/** 檔案 p 換成同名資料夾，裡面有未追蹤的檔案 */
async function fileToFolder() {
  const r = makeRepo();
  r.commit('init', { p: 'p\n', 'other.txt': 'o\n' });
  rmSync(path.join(r.dir, 'p'));
  mkdirSync(path.join(r.dir, 'p'));
  writeFileSync(path.join(r.dir, 'p/new.txt'), 'new\n');
  return { ...r, repo: (await GitRepository.open('git', r.dir))! };
}

test('檔案換成同名資料夾，只提交刪除：資料夾裡沒勾選的檔案不會一起提交', async () => {
  const { repo, git, dir } = await fileToFolder();
  writeFileSync(path.join(dir, 'p/staged.txt'), 'staged\n');
  git('add', '-A', 'p/staged.txt');
  writeFileSync(path.join(dir, 'p/staged.txt'), 'working\n');
  await repo.commitSelected({ full: [], removed: ['p'], patches: [], message: 'remove p' });
  assert.equal(git('show', '--name-status', '--format=', 'HEAD'), 'D\tp');
  assert.equal(git('show', ':p/staged.txt'), 'staged', '資料夾裡暫存的版本保留');
  assert.equal(git('status', '--porcelain'), 'AM p/staged.txt\n?? p/new.txt');
});

test('檔案換成同名資料夾，捨棄刪除：不刪除資料夾裡的檔案，什麼都不改', async () => {
  const { repo, git, dir } = await fileToFolder();
  writeFileSync(path.join(dir, 'other.txt'), 'changed\n');
  await assert.rejects(repo.rollback([{ path: 'other.txt', status: 'M', kind: 'changed' }, { path: 'p', status: 'D', kind: 'changed' }]), /folder/);
  assert.equal(readFileSync(path.join(dir, 'p/new.txt'), 'utf8'), 'new\n');
  assert.equal(readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'changed\n');
  rmSync(path.join(dir, 'p/new.txt'));
  await repo.rollback([{ path: 'p', status: 'D', kind: 'changed' }]);
  assert.equal(readFileSync(path.join(dir, 'p'), 'utf8'), 'p\n');
  assert.equal(git('status', '--porcelain'), 'M other.txt');
});

test('改名後在舊名稱建立新檔：只提交改名不夾帶新檔；捨棄改名不覆寫新檔', async () => {
  const r = makeRepo();
  r.commit('init', { 'old.txt': 'one\ntwo\nthree\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  r.git('mv', 'old.txt', 'new.txt');
  writeFileSync(path.join(r.dir, 'old.txt'), 'mine\n');
  await assert.rejects(repo.rollback([{ path: 'new.txt', oldPath: 'old.txt', status: 'R', kind: 'changed' }]), /old\.txt/);
  assert.equal(readFileSync(path.join(r.dir, 'old.txt'), 'utf8'), 'mine\n');
  assert.ok(existsSync(path.join(r.dir, 'new.txt')));
  await repo.commitSelected({ full: ['new.txt'], removed: ['old.txt'], patches: [], message: 'rename' });
  assert.equal(r.git('show', '--name-status', '--format=', 'HEAD'), 'R100\told.txt\tnew.txt');
  assert.equal(r.git('status', '--porcelain'), '?? old.txt');
});

test('使用者設定偵測複製：複製出來的檔案視為新增，來源檔不受影響', async () => {
  const r = makeRepo();
  const text = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  r.commit('init', { 'src.txt': `${text}\n` });
  r.git('config', 'status.renames', 'copies');
  const repo = (await GitRepository.open('git', r.dir))!;
  writeFileSync(path.join(r.dir, 'copy.txt'), `${text}\n`);
  writeFileSync(path.join(r.dir, 'src.txt'), `${text}\nmine\n`);
  r.git('add', '-A');
  assert.match(r.git('status', '--porcelain'), /^C /m);
  const copy = (await repo.getWorkingChanges()).find((c) => c.path === 'copy.txt')!;
  assert.deepEqual(copy, { path: 'copy.txt', status: 'A', kind: 'changed' });
  await repo.rollback([copy]);
  assert.equal(readFileSync(path.join(r.dir, 'src.txt'), 'utf8'), `${text}\nmine\n`);
});
