import { test } from 'node:test';
import childProcess, { type SpawnOptions } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, promises as fs, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { GitRepository } from '../src/git/repository';
import { setGitLogger } from '../src/git/gitRunner';
import { setBundleProvider } from '../src/messages';
import { makeRepo } from './helpers';

async function setup() {
  const r = makeRepo();
  r.commit('base', { a: 'base\n', b: 'other\n' });
  const repo = (await GitRepository.open('git', r.dir))!;
  const lock = join(r.dir, '.git', 'index.lock');
  const write = (p: string, text: string) => writeFileSync(join(r.dir, p), text);
  const read = (p: string) => readFileSync(join(r.dir, p), 'utf8');
  const submit = () => repo.commitSelected({ full: ['a', 'new'], patches: [], message: 'save' });
  write('a', 'work\n');
  write('new', 'added\n');
  return { ...r, repo, lock, write, read, submit };
}

test('提交後才出現 index.lock，取得後才複製索引並保留等待期間的暫存', async (t) => {
  const { git, lock, write, submit } = await setup();
  const open = fs.open.bind(fs);
  let waited = false;
  t.mock.method(fs, 'open', async (file: string, flags: string) => {
    if (file !== lock || waited) return open(file, flags);
    writeFileSync(lock, 'busy', { flag: 'wx' });
    try {
      return await open(file, flags);
    } finally {
      waited = true;
      unlinkSync(lock);
      write('b', 'staged while busy\n');
      git('add', 'b');
    }
  });
  const result = await submit();
  assert.ok(waited);
  assert.equal(result.indexError, undefined);
  assert.equal(git('show', ':b'), 'staged while busy');
  assert.equal(git('status', '--porcelain'), 'M  b');
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.ok(!existsSync(lock));
});

test('替換索引與移除鎖定檔短暫被占用時，只重試檔案操作', async (t) => {
  const { dir, git, lock, submit } = await setup();
  const rename = fs.rename.bind(fs);
  const unlink = fs.unlink.bind(fs);
  let renames = 0;
  let unlinks = 0;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === join(dir, '.git', 'index') && ++renames === 1) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    return rename(from, to);
  });
  t.mock.method(fs, 'unlink', async (file: string) => {
    if (file === lock && ++unlinks === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return unlink(file);
  });
  assert.equal((await submit()).indexError, undefined);
  assert.deepEqual([renames, unlinks], [2, 2]);
  assert.ok(!existsSync(lock));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
});

for (const amend of [false, true]) {
  test('持續鎖定時保留 HEAD、暫存區、工作區與外部鎖定檔，amend=' + amend, async (t) => {
    const { repo, dir, git, lock, write, read } = await setup();
    if (amend) {
      const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
      setBundleProvider(() => bundle);
      t.after(() => setBundleProvider(() => undefined));
    }
    write('b', 'staged\n');
    git('add', 'b');
    writeFileSync(lock, 'other git');
    const state = () => [git('rev-parse', 'HEAD'), readFileSync(join(dir, '.git', 'index')), read('a'), read('b'), read('new'), readFileSync(lock, 'utf8')];
    const before = state();
    await assert.rejects(repo.commitSelected({ full: amend ? [] : ['a', 'new'], patches: [], message: 'keep', amend }), (e: Error) => {
      assert.ok(e.message.includes(lock), e.message);
      assert.match(e.message, amend ? /確認沒有其他 Git 程式.*刪除/ : /no other Git process.*remove/i);
      assert.doesNotMatch(e.message, /EEXIST/);
      return true;
    });
    assert.deepEqual(state(), before);
  });
}

test('準備暫時索引期間出現的鎖定也會擋下提交', async (t) => {
  const { submit, git, lock } = await setup();
  const head = git('rev-parse', 'HEAD');
  setGitLogger(undefined, ({ args }) => {
    if (args[0] === 'read-tree') writeFileSync(lock, 'external', { flag: 'wx' });
  });
  t.after(() => setGitLogger(undefined, undefined));
  await assert.rejects(submit(), /index\.lock/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(lock, 'utf8'), 'external');
});

test('等待期間 HEAD 前進時不提交先前準備的索引', async (t) => {
  const { submit, git, lock } = await setup();
  const head = git('rev-parse', 'HEAD');
  const next = git('commit-tree', 'HEAD^{tree}', '-p', head, '-m', 'external');
  setGitLogger(undefined, ({ args }) => {
    if (args[0] === 'read-tree') writeFileSync(lock, 'external', { flag: 'wx' });
  });
  t.after(() => setGitLogger(undefined, undefined));
  const lstat = fs.lstat.bind(fs);
  t.mock.method(fs, 'lstat', async (file: string) => {
    const stat = await lstat(file);
    if (file === lock) {
      git('update-ref', 'HEAD', next, head);
      unlinkSync(lock);
    }
    return stat;
  });
  await assert.rejects(submit(), /HEAD changed/);
  assert.equal(git('rev-parse', 'HEAD'), next);
  assert.equal(git('show', ':a'), 'base');
});

test('提交成功後才持續鎖定時，說明如何解除並處理反向差異', async (t) => {
  const { git, lock, submit, repo, read } = await setup();
  const bundle = JSON.parse(readFileSync('l10n/bundle.l10n.zh-tw.json', 'utf8'));
  setBundleProvider(() => bundle);
  t.after(() => setBundleProvider(() => undefined));
  setGitLogger(undefined, ({ args, exitCode }) => {
    if (args[0] === 'commit' && exitCode === 0) writeFileSync(lock, 'other git', { flag: 'wx' });
  });
  t.after(() => setGitLogger(undefined, undefined));
  const result = await submit();
  assert.equal(git('show', 'HEAD:new'), 'added');
  assert.equal(git('show', ':a'), 'base');
  assert.match(result.indexError ?? '', /確認沒有其他 Git 程式.*刪除/);
  assert.ok(result.indexError?.includes(lock));
  assert.doesNotMatch(result.indexError ?? '', /EEXIST/);
  assert.match(result.indexError ?? '', /還原.*提交.*git diff --cached.*git restore --staged/);
  await assert.rejects(repo.saveMergeResult('a', Buffer.from('different')), /確認沒有其他 Git 程式.*刪除/);
  assert.equal(read('a'), 'work\n');
  assert.equal(readFileSync(lock, 'utf8'), 'other git');
});

for (const [code, action] of [['EPERM', 'commit'], ['EACCES', 'shelve'], ['EBUSY', 'stash']]) {
  test('查詢 index.lock 短暫失敗後重試 ' + code + ' ' + action, async (t) => {
    const { repo, git, lock, submit } = await setup();
    const lstat = fs.lstat.bind(fs);
    let queries = 0;
    t.mock.method(fs, 'lstat', async (file: string) => {
      if (file === lock && ++queries === 1) throw Object.assign(new Error(code), { code });
      return lstat(file);
    });
    if (action === 'commit') {
      assert.equal((await submit()).indexError, undefined);
      assert.equal(git('rev-list', '--count', 'HEAD'), '2');
    } else if (action === 'shelve') {
      await repo.shelve('save', 'save', ['a']);
      assert.equal((await repo.listShelves()).length, 1);
    } else {
      await repo.stashPush('save', false);
      assert.equal((await repo.listStashes()).length, 1);
    }
    assert.ok(queries >= 2);
    assert.ok(!existsSync(lock));
  });
}

test('查詢 index.lock 持續失敗，重試用完才提示權限問題', async (t) => {
  const { git, lock, submit, read } = await setup();
  const head = git('rev-parse', 'HEAD');
  const lstat = fs.lstat.bind(fs);
  let queries = 0;
  t.mock.method(fs, 'lstat', async (file: string) => {
    if (file !== lock) return lstat(file);
    queries++;
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  });
  const timer = t.mock.method(globalThis, 'setTimeout');
  await assert.rejects(submit(), (e: Error) => {
    assert.match(e.message, /permission/i);
    assert.doesNotMatch(e.message, /remove|delete|EPERM/i);
    assert.ok(e.message.includes(lock));
    return true;
  });
  assert.equal(queries, 6);
  assert.deepEqual(timer.mock.calls.map((c) => c.arguments[1]), [150, 300, 450, 600, 750]);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', ':a'), 'base');
  assert.equal(read('a'), 'work\n');
});

for (const code of ['EACCES', 'EPERM']) {
  test('索引權限錯誤不建議刪除鎖定檔 ' + code, async (t) => {
    const { repo, lock, read } = await setup();
    const open = fs.open.bind(fs);
    t.mock.method(fs, 'open', async (file: string, flags: string) => {
      if (file === lock) throw Object.assign(new Error(code), { code, path: file });
      return open(file, flags);
    });
    await assert.rejects(repo.saveMergeResult('a', Buffer.from('different')), (e: Error) => {
      assert.match(e.message, /permission/i);
      assert.doesNotMatch(e.message, /remove|delete|EACCES|EPERM/i);
      assert.ok(e.message.includes(lock));
      return true;
    });
    assert.equal(read('a'), 'work\n');
    assert.ok(!existsSync(lock));
  });
}

for (const action of ['shelve', 'keep', 'push', 'apply', 'pop-index']) {
  test('短暫鎖定解除後只執行一次 stash ' + action, async (t) => {
    const { repo, git, read, lock } = await setup();
    const apply = action === 'apply' || action === 'pop-index';
    if (apply) {
      git('add', 'a');
      git('stash', 'push', '-qm', 'before');
    }
    const hash = apply ? git('rev-parse', 'refs/stash') : '';
    const started: string[] = [];
    setGitLogger(({ args }) => {
      if (args[0] === 'stash' && ['push', 'apply'].includes(args[1])) started.push(args[1]);
    }, undefined);
    t.after(() => setGitLogger(undefined, undefined));
    writeFileSync(lock, 'busy');
    const timer = setTimeout(() => unlinkSync(lock), 250);
    t.after(() => clearTimeout(timer));
    if (apply) await repo.stashApply(hash, { index: action === 'pop-index', pop: action === 'pop-index' });
    else if (action === 'push') await repo.stashPush('save', false);
    else await repo.shelve('save', 'save', ['a'], action === 'keep');
    assert.deepEqual(started, action === 'keep' ? ['push', 'apply'] : [apply ? 'apply' : 'push']);
    assert.equal(read('a'), apply || action === 'keep' ? 'work\n' : 'base\n');
    assert.equal(read('new'), 'added\n');
    assert.equal(git('show', ':a'), action === 'pop-index' ? 'work' : 'base');
    assert.equal((await repo.listStashes()).length, action === 'push' || action === 'apply' ? 1 : 0);
    assert.equal((await repo.listShelves()).length, action === 'shelve' || action === 'keep' ? 1 : 0);
    assert.ok(!existsSync(lock));
  });
}

test('stash 已啟動後才報 index.lock 不重送指令', async (t) => {
  const { repo, read } = await setup();
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (cmd: string, args: string[], options: SpawnOptions) => {
    if (!args.includes('stash')) return spawn(cmd, args, options);
    return spawn(process.execPath, ['-e', `
      require('node:fs').appendFileSync('calls', 'x');
      console.error("fatal: Unable to create 'index.lock': File exists");
      process.exitCode = 1;
    `], options);
  });
  await assert.rejects(repo.stashPush('test', false), /index\.lock/);
  assert.equal(read('calls'), 'x');
});
