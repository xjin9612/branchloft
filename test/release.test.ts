import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

test('CI 與發佈共用 Node 版本，指定執行環境與逾時', () => {
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.match(ci, /os: \[ubuntu-26\.04, windows-2025\]/);
  assert.match(release, /runs-on: ubuntu-26\.04/);
  assert.match(readFileSync('.node-version', 'utf8').trim(), /^\d+$/);
  for (const workflow of [ci, release]) {
    assert.match(workflow, /node-version-file: \.node-version\b/);
    assert.match(workflow, /timeout-minutes:/);
    assert.doesNotMatch(workflow, /(?:ubuntu|windows)-latest/);
  }
});

/** release.yml 中各個工作的內容 */
function releaseJobs(): Record<string, string> {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8').replace(/\r\n/g, '\n');
  return Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?=  [\w-]+:\n)/).slice(1).map((job) => [job.slice(2, job.indexOf(':')), job]));
}

test('發佈在打包前檢查 CI，並授權讀取 Actions', () => {
  const { package: job } = releaseJobs();
  assert.match(job, /actions: read/);
  assert.match(job, /GH_TOKEN: \${{ github\.token }}\s+run: node scripts\/check-release-ci\.mjs[\s\S]+npm run package/);
});

test('三個發佈工作都使用打包工作產生的同一個 .vsix', () => {
  const { package: pack, 'github-release': release, store, ...rest } = releaseJobs();
  assert.deepEqual(Object.keys(rest), []);
  assert.match(pack, /upload-artifact@[^\n]+\n\s+with:\n\s+name: release\n\s+path: \|\n\s+\*\.vsix\n\s+release-notes\.md\n/);
  for (const job of [release, store]) {
    assert.match(job, /needs: package\n/);
    assert.match(job, /download-artifact@[^\n]+\n\s+with:\n\s+name: release\n/);
    assert.doesNotMatch(job, /npm run package/);
  }
  assert.match(release, /gh release create "\$GITHUB_REF_NAME" \.\/\*\.vsix [\s\S]+--notes-file release-notes\.md [\s\S]+--verify-tag/);
  assert.match(store, /run: npx --no-install \${{ matrix\.publish }} --skip-duplicate --packagePath \.\/\*\.vsix\n/);
});

test('預發布版在打包時加上標記', () => {
  const { package: pack, 'github-release': release } = releaseJobs();
  assert.match(pack, /outputs:\n\s+prerelease: \${{ steps\.version\.outputs\.prerelease }}\n/);
  assert.match(pack, /id: version\n\s+run: node scripts\/check-version\.mjs\n/);
  assert.match(pack, /PRERELEASE: \${{ steps\.version\.outputs\.prerelease }}/);
  assert.match(release, /PRERELEASE: \${{ needs\.package\.outputs\.prerelease }}[\s\S]+flags\+=\(--prerelease\)/);
  assert.match(releaseJobs().package, /PRERELEASE" == "true" \]\]; then flags\+=\(--pre-release\); fi\s+npm run package -- "\${flags\[@\]}"/);
});

test('只有商店的發佈工作能取得 OIDC，且要經過 marketplace 核准', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  const { store, ...others } = releaseJobs();
  assert.match(workflow, /^permissions: {}$/m);
  assert.doesNotMatch(workflow, /secrets\./);
  assert.match(store, /environment: marketplace\n/);
  assert.match(store, /id-token: write/);
  assert.match(store, /store: VS Code Marketplace\n\s+publish: vsce publish --oidc\n\s+- store: Open VSX\n\s+publish: ovsx publish --trusted-publishing\n/);
  // id-token 對整個工作有效，套件的安裝腳本也拿得到
  assert.match(store, /npm ci --ignore-scripts\n/);
  for (const [name, job] of Object.entries(others)) assert.doesNotMatch(job, /id-token: write/, name);
});

test('發佈只接受 tag 指向的 commit 在同一輪 CI 的兩個平台都成功', async () => {
  const { checkReleaseCI } = await import(pathToFileURL(path.resolve('scripts/check-release-ci.mjs')).href);
  const sha = 'a'.repeat(40);
  const success = { head_sha: sha, status: 'completed', conclusion: 'success' };
  const run = { ...success, id: 17, event: 'push', head_branch: 'main' };
  const linux = { ...success, run_id: run.id, name: 'test (ubuntu-26.04)' };
  const windows = { ...linux, name: 'test (windows-2025)' };
  const check = (runs: object[], jobs: object[]) => checkReleaseCI(sha, (url: string) => {
    if (url.includes('/workflows/ci.yml/runs?')) {
      assert.ok(url.includes('head_sha=' + sha));
      return { workflow_runs: runs };
    }
    assert.match(url, /\/runs\/17\/jobs\?filter=latest/);
    return { jobs };
  });
  const both = [windows, linux];
  check([run], both);
  assert.throws(() => check([], both), /CI/);
  for (const invalid of [{ head_sha: 'other' }, { status: 'queued' }, { conclusion: 'failure' }, { event: 'pull_request' }]) {
    assert.throws(() => check([{ ...run, ...invalid }, run], both), /CI/);
  }
  for (const job of both) {
    const other = both.filter((j) => j !== job);
    const os = new RegExp(job.name.split('(')[1].slice(0, -1).replace('.', '\\.'));
    assert.throws(() => check([run], other), os);
    for (const invalid of [{ run_id: 18 }, { head_sha: 'other' }, { status: 'in_progress' }, { conclusion: 'failure' }, { conclusion: 'skipped' }]) {
      assert.throws(() => check([run], [...other, { ...job, ...invalid }]), os);
    }
  }
  assert.throws(() => checkReleaseCI(sha, () => { throw new Error('API failure'); }), /API failure/);
});
