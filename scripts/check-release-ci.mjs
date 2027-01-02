import { execFileSync } from 'node:child_process';

const platforms = ['ubuntu-26.04', 'windows-2025'];

export function checkReleaseCI(sha, get) {
  const actions = 'repos/{owner}/{repo}/actions';
  const { workflow_runs: [run] } = get(`${actions}/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=1`);
  const passed = (item) => item.head_sha === sha && item.status === 'completed' && item.conclusion === 'success';
  if (!run || run.event !== 'push' || run.head_branch !== 'main' || !passed(run)) {
    throw new Error(`找不到 ${sha} 在 main 通過的 CI。請確認該提交已推送到 main，並等兩個平台的測試通過後再重跑發佈。`);
  }
  const { jobs } = get(`${actions}/runs/${run.id}/jobs?filter=latest&per_page=100`);
  for (const os of platforms) {
    const name = `test (${os})`;
    const job = jobs.find((j) => j.run_id === run.id && j.name === name);
    if (!job || !passed(job)) throw new Error(`CI #${run.id} 未確認 ${sha} 的 ${name} 成功。請檢查該工作後再重跑發佈。`);
  }
}

if (import.meta.main) {
  try {
    // checkout 已將 tag 解參照，附註標籤也以實際打包的 commit 比對。
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    checkReleaseCI(sha, (url) => JSON.parse(execFileSync('gh', ['api', url], { encoding: 'utf8' })));
  } catch (e) {
    console.error('無法確認發佈所需的 CI 結果。', e.message);
    process.exitCode = 1;
  }
}
