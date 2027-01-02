import type { StashFile } from './protocol';

export const shelfPaths = (f: StashFile) => f.oldPath && f.status === 'R' ? [f.path, f.oldPath] : [f.path];

/** Git 會展開資料夾的 pathspec。若包含不能取回的項目，只傳可取回的檔名。 */
export function unshelveSelection(files: readonly StashFile[], selected: readonly string[], added?: readonly string[]) {
  const newFiles = new Set(files.filter((f) => f.untracked).map((f) => f.path));
  const paths = new Set(added ? selected : selected.filter((p) => !newFiles.has(p)));
  const untracked = new Set(added ?? selected.filter((p) => newFiles.has(p)));
  const skipped: string[] = [];
  const excluded = new Set<string>();
  for (const f of files) {
    if (added && !f.manual) continue;
    const names = shelfPaths(f);
    const parents = selected.filter((p) => names.some((name) => name.startsWith(p + '/')));
    if (f.manual) {
      if (!parents.length && !names.some((p) => paths.has(p) || untracked.has(p))) continue;
      skipped.push(f.manual);
      for (const p of [...names, ...parents]) excluded.add(p);
    } else if (!added && parents.length) {
      for (const p of names) (f.untracked ? untracked : paths).add(p);
    }
  }
  for (const p of excluded) {
    paths.delete(p);
    untracked.delete(p);
  }
  return { paths: [...paths], untracked: [...untracked], skipped, excluded: [...excluded] };
}

/** 同一棵 Git tree 無法同時保留上層檔案與子檔。未追蹤檔案另存於第三個 parent。 */
export function missingShelfFiles(files: readonly StashFile[], selected: ReadonlySet<string>, added: ReadonlySet<string>): string[] {
  const parents = new Set<string>();
  for (const p of selected) {
    for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) parents.add(p.slice(0, i));
  }
  const missing: string[] = [];
  for (const f of files) {
    const paths = shelfPaths(f);
    const chosen = f.untracked ? added : selected;
    if (paths.every((p) => chosen.has(p))) continue;
    if (paths.some((p) => {
      if (!f.untracked && (selected.has(p) || parents.has(p))) return true;
      for (let i = p.indexOf('/'); i >= 0; i = p.indexOf('/', i + 1)) if (selected.has(p.slice(0, i))) return true;
      return false;
    })) missing.push(f.path);
  }
  return missing;
}
