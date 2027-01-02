import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitRepository, ShelfKeptError } from '../src/git/repository';
import { buildPatch, parseFileDiff } from '../src/git/parsers';
import { makeRepo } from './helpers';

async function workspace(files = { a: 'orig\n' } as Record<string, string>) {
  const r = makeRepo();
  r.commit('base', files);
  const repo = (await GitRepository.open('git', r.dir))!;
  const file = (p: string) => join(r.dir, p);
  const write = (p: string, text: string | Buffer) => writeFileSync(file(p), text);
  const read = (p: string) => readFileSync(file(p), 'utf8');
  const submit = (full: string[], removed: string[] = []) => repo.commitSelected({ full, removed, message: 'change', patches: [] });
  return { ...r, file, write, read, repo, submit };
}

test('Rollback 不覆蓋上層的新檔', async () => {
  const { repo, git, write, read } = await workspace({ 'a/f': 'orig' });
  git('rm', '-qr', 'a');
  write('a', 'mine');
  await assert.rejects(repo.rollback(await repo.getWorkingChanges()));
  assert.equal(read('a'), 'mine');
});

for (const parent of [true, false]) {
  test('Rollback 不清除未選取的暫存' + (parent ? '上層檔案' : '子檔案'), async () => {
    const { repo, git, file, write, read } = await workspace(parent ? { 'a/f': 'base\n', 'a/g': 'other\n' } : { a: 'base\n' });
    const staged = parent ? 'a' : 'a/sub/f';
    const restore = parent ? 'a/g' : 'a';
    rmSync(file('a'), { recursive: true });
    if (!parent) mkdirSync(file('a/sub'), { recursive: true });
    write(staged, 'staged only\n');
    write('extra', 'added\n');
    git('add', '-A');
    rmSync(file('a'), { recursive: true });
    if (parent) {
      mkdirSync(file('a'));
      write('a/f', 'working\n');
    }
    const index = git('ls-files', '-s');
    const items = (await repo.getWorkingChanges()).filter((c) => c.path === restore || c.path === 'extra');
    await assert.rejects(repo.rollback(items), (e: Error) => e.message.endsWith(': ' + staged));
    assert.equal(git('ls-files', '-s'), index);
    assert.equal(existsSync(file(restore)), false);
    if (parent) assert.equal(read('a/f'), 'working\n');
    assert.equal(read('extra'), 'added\n');
  });
}

test('Rollback 在改名目的地無法移出暫存區時，其他路徑也不變', async () => {
  const { repo, git, write, read, file } = await workspace({ a: 'abc\n'.repeat(40), b: 'b' });
  git('mv', 'a', 'new');
  write('new', read('new') + 'extra\n');
  git('add', 'new');
  write('new', 'work');
  write('b', 'work');
  await assert.rejects(repo.rollback(await repo.getWorkingChanges()));
  assert.equal(read('b'), 'work');
  assert.equal(existsSync(file('a')), false);
});

test('分支已消失時 checkout 不得捨棄同名檔案', async () => {
  const { repo, git, write, read } = await workspace();
  git('branch', 'a');
  git('branch', '-d', 'a');
  write('a', 'mine');
  await assert.rejects(repo.checkout('a'));
  assert.equal(read('a'), 'mine');
  git('tag', 'a');
  await assert.rejects(repo.checkout('a'));
  await repo.checkout('refs/tags/a', { detach: true });
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  await repo.checkout('main');
  const revision = git('rev-parse', 'HEAD');
  await repo.checkout(revision, { detach: true });
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
  git('remote', 'add', 'origin', '.');
  git('update-ref', 'refs/remotes/origin/topic', revision);
  await repo.checkout('origin/topic', { track: true });
  assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/topic');
  git('update-ref', '-d', 'refs/remotes/origin/topic');
  await assert.rejects(repo.checkout('origin/topic', { track: true }));
  assert.equal(read('a'), 'mine');
});

for (const nested of [true, false]) {
  test(`取回未追蹤檔案不覆蓋${nested ? '父' : '子'}路徑`, async () => {
    const { repo, file, write, read } = await workspace();
    if (nested) mkdirSync(file('d'));
    const p = nested ? 'd/f' : 'd';
    const other = nested ? 'd' : 'd/f';
    write(p, 'shelf');
    await repo.shelve('s', 'test', [p]);
    if (!nested) mkdirSync(file('d'));
    write(other, 'mine');
    await assert.rejects(repo.unshelve((await repo.listShelves())[0], [p], { overwrite: [p] }));
    assert.equal(read(other), 'mine');
  });
  test(`提交新增前核對未選的${nested ? '父' : '子'}路徑`, async () => {
    const old = nested ? 'a' : 'a/f';
    const added = nested ? 'a/f' : 'a';
    const { submit, git, file, write } = await workspace({ [old]: 'orig' });
    write(old, 'stage');
    git('add', old);
    rmSync(file('a'), { recursive: true });
    if (nested) mkdirSync(file('a'));
    write(added, 'work');
    await assert.rejects(submit([added]), /select/i);
    assert.equal(git('show', ':' + old), 'stage');
    await submit([added], [old]);
    assert.equal(git('status', '--porcelain'), '');
  });
}

test('僅在 index 的子路徑不能被新增的同名檔案清除', async () => {
  const { submit, git, file, write } = await workspace();
  mkdirSync(file('d'));
  write('d/f', 'mine');
  git('add', 'd/f');
  rmSync(file('d'), { recursive: true });
  write('d', 'work');
  await assert.rejects(submit(['d']), /d\/f/);
  await assert.rejects(submit(['d', 'd/f']), /save the staged/i);
  assert.equal(git('show', ':d/f'), 'mine');
});

test('改名後舊位置有新檔，擱置不得夾帶新檔', async () => {
  const { repo, git, write, read } = await workspace();
  git('mv', 'a', 'b');
  write('a', 'other');
  await assert.rejects(repo.shelve('s', 'test', ['a', 'b']));
  assert.equal(read('a'), 'other');
});

test('改名目的地消失或改成目錄時不展開目錄', async () => {
  const { submit, git, file, write } = await workspace();
  git('mv', 'a', 'b');
  rmSync(file('b'));
  await assert.rejects(submit(['b'], ['a']), /review/i);
  mkdirSync(file('b'));
  write('b/f', 'other');
  await assert.rejects(submit(['b'], ['a']));
  assert.equal(git('show', 'HEAD:a'), 'orig');
});

test('強制加入的忽略檔可提交', async () => {
  const { submit, git, write } = await workspace({ '.gitignore': '*.log\n' });
  write('k.log', 'mine');
  git('add', '-f', 'k.log');
  await submit(['k.log']);
  assert.equal(git('show', 'HEAD:k.log'), 'mine');
});

for (const scenario of ['相鄰行', '二進位', '提交中重新暫存']) {
  test('逐段提交保留另行暫存的內容 ' + scenario, async () => {
    const lines = Array.from({ length: 36 }, (_, i) => i + '\n').join('');
    const { repo, git, write } = await workspace({ a: lines });
    write('a', scenario === '二進位' ? 'bin\0ary' : lines.replace('3\n', 'saved\n'));
    git('add', 'a');
    const working = lines.replace('2\n', 'new\n').replace('29\n', 'later\n');
    write('a', working);
    const diff = parseFileDiff((await repo.rawFileDiff('a')).toString());
    const patch = Buffer.from(buildPatch(diff.header, diff.hunks, new Set([0]))!);
    let expected = git('show', ':a');
    if (scenario === '提交中重新暫存') {
      const head = repo.headHash.bind(repo);
      let calls = 0;
      repo.headHash = async () => {
        if (++calls === 2) {
          write('a', 'changed');
          git('add', 'a');
          expected = 'changed';
          write('a', working);
        }
        return head();
      };
    }
    const result = await repo.commitSelected({ full: [], message: 'part', patches: [{ path: 'a', patch }] });
    const staged = git('show', ':a');
    if (scenario === '相鄰行') assert.equal(staged, expected.replace('2\n', 'new\n'));
    else {
      assert.equal(staged, expected);
      assert.ok(result.indexError);
    }
    assert.equal(git('show', 'HEAD:a'), lines.replace('2\n', 'new\n').trim());
  });
}

for (const encoding of [false, true]) {
  test('合併結果套用 Git 轉換 ' + (encoding ? 'UTF-16LE' : 'CRLF'), async () => {
    const { repo, git, write, file } = await workspace({ '.gitattributes': encoding ? 'a text working-tree-encoding=UTF-16LE\n' : 'a text eol=crlf\n' });
    const change = (s: string) => {
      write('a', Buffer.from(s + '\r\n', encoding ? 'utf16le' : 'utf8'));
      git('add', 'a');
      git('commit', '-qm', s);
    };
    change('base');
    git('switch', '-qc', 'side');
    change('side');
    git('switch', '-q', 'main');
    change('ours');
    await assert.rejects(repo.merge('refs/heads/side'));
    await repo.saveMergeResult('a', Buffer.from('abc\n'));
    assert.equal(git('show', ':a'), 'abc');
    assert.equal(readFileSync(file('a'), encoding ? 'utf16le' : 'utf8'), encoding ? 'abc\n' : 'abc\r\n');
  });
}

for (const action of ['apply', 'ours'] as const) {
  test('過期的合併分頁保留外部修改 ' + action, async () => {
    const { repo, git, write, read } = await workspace();
    git('switch', '-qc', 'side');
    write('a', 'side');
    git('commit', '-qam', 'side');
    git('switch', '-q', 'main');
    write('a', 'ours');
    git('commit', '-qam', 'ours');
    await assert.rejects(repo.merge('refs/heads/side'));
    const opened = await repo.conflictVersions('a');
    write('a', 'external');
    const save = () => action === 'apply' ? repo.saveMergeResult('a', Buffer.from('old'), opened.snapshot) : repo.acceptConflictSide(['a'], 'ours', opened.snapshot);
    await assert.rejects(save());
    assert.equal(read('a'), 'external');
    git('merge', '--abort');
    await assert.rejects(save());
  });
}

test('Amend 不得修改預覽後的新 HEAD', async () => {
  const { repo, git } = await workspace();
  const expectedHead = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'next');
  await assert.rejects(repo.commitSelected({ full: [], patches: [], amend: true, expectedHead, message: 'wrong' }));
  assert.equal(git('log', '-1', '--format=%s'), 'next');
});

test('合併結果無法轉為工作區編碼時保留原檔和衝突', async () => {
  const { repo, git, read, write } = await workspace({ a: 'base\n', '.gitattributes': 'a text working-tree-encoding=ISO-8859-1\n' });
  git('switch', '-qc', 'side');
  write('a', 'side\n');
  git('commit', '-qam', 'side');
  git('switch', '-q', 'main');
  write('a', 'ours\n');
  git('commit', '-qam', 'ours');
  await assert.rejects(repo.merge('refs/heads/side'));
  const before = read('a');
  await assert.rejects(repo.saveMergeResult('a', Buffer.from('中文\n')));
  assert.equal(read('a'), before);
  assert.deepEqual(await repo.conflictedPaths(), ['a']);
});

test('資料夾換成檔案可一起擱置刪除與新檔', async () => {
  const { repo, git, file, write, read } = await workspace({ 'a/f': 'base\n' });
  rmSync(file('a'), { recursive: true });
  write('a', 'mine\n');
  await repo.shelve('s', 'test', ['a/f', 'a']);
  assert.equal(read('a/f'), 'base\n');
  const [shelf] = await repo.listShelves();
  assert.equal(git('show', shelf.parents[2] + ':a'), 'mine');
  assert.equal(git('status', '--porcelain'), '');
});

for (const keep of [false, true]) {
  test('擱置保留僅在暫存區的子檔案' + (keep ? '（保留工作區）' : ''), async () => {
    const { repo, git, file, write } = await workspace();
    rmSync(file('a'));
    mkdirSync(file('a'));
    write('a/f', 'staged only\n');
    git('add', 'a/f');
    rmSync(file('a'), { recursive: true });
    const blob = git('rev-parse', ':a/f');
    const hash = await repo.shelve('s', 'test', ['a', 'a/f'], keep);
    assert.ok(hash);
    assert.equal(git('rev-parse', hash + '^2:a/f'), blob);
    if (keep) assert.equal(git('rev-parse', ':a/f'), blob);
    else assert.equal(git('status', '--porcelain'), '');
  });

  test('擱置遇到 stash.lock 時保留上層暫存版本' + (keep ? '（保留工作區）' : ''), async () => {
    const { repo, git, file, write, read } = await workspace({ 'a/f': 'base\n', gone: 'deleted\n' });
    rmSync(file('a'), { recursive: true });
    write('a', 'staged only\n');
    git('add', 'a');
    git('rm', 'gone');
    write('a', 'working\n');
    const index = git('ls-files', '-s');
    const paths = ['a/f', 'a', 'gone'];
    write('.git/refs/stash.lock', '');
    await assert.rejects(repo.shelve('s', 'test', paths, keep));
    assert.equal(git('ls-files', '-s'), index);
    assert.equal(read('a'), 'working\n');
    assert.equal(existsSync(file('gone')), false);
    assert.deepEqual(await repo.listShelves(), []);
    assert.equal(git('stash', 'list'), '');

    rmSync(file('.git/refs/stash.lock'));
    const hash = await repo.shelve('s', 'test', paths, keep);
    assert.ok(hash);
    assert.equal(git('show', hash + '^2:a'), 'staged only');
    assert.equal(git('show', hash + ':a'), 'working');
    if (keep) {
      assert.equal(git('ls-files', '-s'), index);
      assert.equal(read('a'), 'working\n');
    } else assert.equal(git('status', '--porcelain'), '');
  });
}

test('擱置中途失敗保留上層暫存版本與已暫存的刪除', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const { repo, git, file, write } = await workspace({ 'a/f': 'base\n', 'locked/f': 'base\n', gone: 'deleted\n' });
  rmSync(file('a'), { recursive: true });
  write('a', 'staged only\n');
  git('add', 'a');
  git('rm', 'gone');
  write('a', 'working\n');
  write('locked/f', 'changed\n');
  chmodSync(file('locked'), 0o555);
  try {
    await assert.rejects(repo.shelve('s', 'test', ['a/f', 'a', 'gone', 'locked/f']), ShelfKeptError);
  } finally {
    chmodSync(file('locked'), 0o755);
  }
  const [shelf] = await repo.listShelves();
  assert.equal(git('show', shelf.hash + '^2:a'), 'staged only');
  assert.equal(git('ls-tree', shelf.hash + '^2', '--', 'gone'), '');
  assert.equal(git('show', shelf.hash + ':a'), 'working');
});

for (const link of [false, true]) for (const side of ['ours', 'theirs'] as const) {
  test('上層被占用時只採用刪除側 ' + [link, side], { skip: link && process.platform === 'win32' }, async () => {
    const { repo, git, file, write, read } = await workspace({ 'a/f': 'base\n', 'target/f': 'mine\n' });
    git('switch', '-qc', 'side');
    if (side === 'theirs') git('rm', '-q', 'a/f');
    else write('a/f', 'side\n');
    git('commit', '-qam', 'side');
    git('switch', '-q', 'main');
    if (side === 'ours') git('rm', '-q', 'a/f');
    else write('a/f', 'ours\n');
    git('commit', '-qam', 'ours');
    await assert.rejects(repo.merge('refs/heads/side'));
    const { snapshot } = await repo.conflictVersions('a/f');
    rmSync(file('a'), { recursive: true });
    if (link) symlinkSync('target', file('a'), 'dir');
    else write('a', 'external');
    const index = git('ls-files', '-s');
    await assert.rejects(repo.acceptConflictSide(['a/f'], side === 'ours' ? 'theirs' : 'ours'));
    assert.equal(git('ls-files', '-s'), index);
    await repo.acceptConflictSide(['a/f'], side, side === 'theirs' ? snapshot : undefined);
    assert.equal(git('ls-files', '-s'), index.split('\n').filter((l) => !l.endsWith('\ta/f')).join('\n'));
    assert.equal(read('target/f'), 'mine\n');
    if (link) assert.equal(readlinkSync(file('a')), 'target');
    else assert.equal(read('a'), 'external');
  });
}

test('資料夾換成檔案仍能列出原路徑的衝突，禁止覆蓋上層', async () => {
  const { repo, git, file, write, read } = await workspace({ 'a/f': 'base\n' });
  git('switch', '-qc', 'side');
  write('a/f', 'side\n');
  git('commit', '-qam', 'side');
  git('switch', '-q', 'main');
  write('a/f', 'ours\n');
  git('commit', '-qam', 'ours');
  await assert.rejects(repo.merge('refs/heads/side'));
  rmSync(file('a'), { recursive: true });
  write('a', 'external');
  const changes = await repo.getWorkingChanges();
  assert.ok(changes.some((c) => c.path === 'a/f' && c.kind === 'conflict'));
  await assert.rejects(repo.rollback(changes));
  await assert.rejects(repo.acceptConflictSide(['a/f'], 'theirs'));
  assert.equal(read('a'), 'external');
});

for (const setting of ['false', 'true', 'input', 'text=auto', 'text eol=crlf']) {
  for (const ending of ['CRLF', 'LF', 'mixed']) {
    test('既有換行合併 ' + setting + ' ' + ending, async () => {
      const contents = (s: string) => s + (ending === 'LF' ? '\n' : '\r\n') + 'end' + (ending === 'CRLF' ? '\r\n' : '\n');
      const { repo, git, write, read } = await workspace({ a: contents('base') });
      git('switch', '-qc', 'side');
      write('a', contents('side'));
      git('commit', '-qam', 'side');
      git('switch', '-q', 'main');
      write('a', contents('ours'));
      git('commit', '-qam', 'ours');
      if (setting === 'text=auto') write('.gitattributes', 'a text=auto\n');
      else if (!setting.startsWith('text')) git('config', 'core.autocrlf', setting);
      await assert.rejects(repo.merge('refs/heads/side'));
      assert.deepEqual(await repo.conflictedPaths(), ['a']);
      // 既有 CRLF 與強制正規化的屬性會讓 Git 在合併前判定工作區不乾淨。
      if (setting === 'text eol=crlf') write('.gitattributes', 'a text eol=crlf\n');
      const result = contents('resolved');
      await repo.saveMergeResult('a', Buffer.from(result));
      assert.deepEqual(await repo.conflictedPaths(), []);
      const lf = result.replace(/\r\n/g, '\n');
      const expected = setting === 'text eol=crlf' ? lf : result;
      assert.equal(await repo.exec(['cat-file', 'blob', ':a']), expected);
      assert.equal(read('a'), setting === 'text eol=crlf' || (setting === 'true' && ending === 'LF') ? lf.replace(/\n/g, '\r\n') : result);
    });
  }
}

for (const [label, staged, committed] of [
  ['同處多一行', 'A\n', 'A\nA2\n'],
  ['插入後改其中一行', 'A\nB\n4\n', 'A\nC\n4\n'],
  ['刪除後改成取代', '', 'new\n'],
  ['相鄰行有獨立修改', '4\nsaved\n', 'A\nA2\n5\n'],
  ['前一行有插入', 'saved\n4\n', 'A\nA2\n'],
  ['後一行有插入', '4\nsaved\n', 'A\nA2\n'],
]) {
  test('逐段提交以選取範圍內的增刪行為準 ' + label, async () => {
    const lines = Array.from({ length: 36 }, (_, i) => (i + 1) + '\n').join('');
    const { repo, git, write } = await workspace({ a: lines });
    const range = label === '相鄰行有獨立修改' ? '4\n5\n' : '4\n';
    write('a', lines.replace(range, staged).replace('28\n', 'other staged\n'));
    git('add', 'a');
    const expected = lines.replace(range, committed);
    write('a', expected.replace('28\n', 'later\n'));
    const diff = await repo.fileDiff('a');
    const patch = Buffer.from(buildPatch(diff.header, diff.hunks, new Set([0]))!);
    const result = await repo.commitSelected({ full: [], message: 'part', patches: [{ path: 'a', patch }] });
    assert.equal(git('show', 'HEAD:a'), expected.trimEnd());
    let kept = expected;
    if (label === '相鄰行有獨立修改') kept = expected.replace('5\n', 'saved\n');
    if (label === '前一行有插入') kept = expected.replace('A\n', 'saved\nA\n');
    if (label === '後一行有插入') kept = expected.replace('A2\n', 'A2\nsaved\n');
    assert.equal(git('show', ':a'), kept.replace('28\n', 'other staged\n').trimEnd());
    assert.equal(result.indexError, undefined);
  });
}

test('逐段提交區間與行數不同的暫存區間部分重疊，保留原值並提示', async () => {
  const lines = Array.from({ length: 36 }, (_, i) => (i + 1) + '\n').join('');
  const { repo, git, write } = await workspace({ a: lines });
  const staged = lines.replace('4\n5\n', 'combined\n');
  write('a', staged);
  git('add', 'a');
  write('a', lines.replace('4\n', 'new\n').replace('28\n', 'later\n'));
  const diff = await repo.fileDiff('a');
  const patch = Buffer.from(buildPatch(diff.header, diff.hunks, new Set([0]))!);
  const result = await repo.commitSelected({ full: [], message: 'part', patches: [{ path: 'a', patch }] });
  assert.ok(result.indexError);
  assert.equal(git('show', ':a'), staged.trimEnd());
});
