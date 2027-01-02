// 手動測試用的範例 repo 統一放在專案旁邊的 branchloft-test 資料夾（不放在專案資料夾的上一層到處都是）：
//   <上一層>/branchloft-test/
//     playground/            make-playground.mjs（手動測試清單用）
//     playground-remotes/    playground 的遠端與模擬的另一台電腦
//     large-repo/            make-large-repo.mjs（大型 repo、長線性分支折疊）
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SANDBOX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'branchloft-test');

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function fixtureTarget(input) {
  if (!input.trim()) throw new Error('目標路徑不可空白');
  const target = path.resolve(input);
  let existing = target;
  let actual;
  for (;;) {
    try {
      actual = path.resolve(realpathSync.native(existing), path.relative(existing, target));
      break;
    } catch (e) {
      if (e.code !== 'ENOENT' || existing === path.dirname(existing)) throw e;
      existing = path.dirname(existing);
    }
  }
  for (const protectedDir of [project, process.cwd()]) {
    const rel = path.relative(actual, realpathSync.native(protectedDir));
    if (actual === path.parse(actual).root || !rel || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep))) {
      throw new Error(`目標不可包含目前目錄或專案目錄：${target}`);
    }
  }
  return target;
}
