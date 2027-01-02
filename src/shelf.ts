// Shelf 的跨 repo 協調：同一次擱置的各 repo 共用 id，清單依 id 合併成一筆；
// 擱置中途失敗時把已擱置的 repo 還原，不留下只擱置一半的狀態；取回時逐 repo 執行並回報結果。
// 不依賴 vscode，方便以真實 git repo 做單元測試。
import { runExclusive } from './git/exclusive';
import { missingShelfFiles, unshelveSelection } from './shared/shelf';
import { t } from './messages';
import { ApplyConflictError, ShelfKeptError, type GitRepository, type ShelveProgress, type UnshelveProgress } from './git/repository';
import type { ShelfGroup, ShelfInfo, StashFile } from './shared/protocol';

export type { ShelfGroup };

export interface UnshelveOutcome {
  skipped?: string[];
  root: string;
  /** 可套用的檔案都取回且沒有衝突 */
  ok: boolean;
  /** 有衝突：變更已套用，衝突標記留在檔案中（可用衝突對話框處理） */
  conflict?: boolean;
  /** 從擱置移除取回的檔案後，這個 repo 的部分是否還有剩（kept）或已整筆刪除（dropped）；沒有移除時為 undefined */
  removed?: 'kept' | 'dropped';
  /** 暫存的版本放不回暫存區的檔案：工作區已更新，檔案仍留在擱置 */
  stagedKept?: string[];
  /** 完全沒有取回的路徑，不能移入 changelist */
  untouched?: string[];
  /** 工作區已套用，但還原暫存或清理擱置失敗 */
  applied?: boolean;
  /** 失敗原因或衝突訊息（git 的錯誤訊息） */
  error?: string;
}

/** 依時間排序、同一毫秒也不會重複的 id（只用 ref 名稱允許的字元） */
export function newShelfId(now = Date.now()): string {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 跨 repo 的擱置、取回與讀取清單依序執行：清單不會讀到只處理一半的擱置 */
const oneAtATime = <T>(fn: () => Promise<T>) => runExclusive('shelf', fn);

/** 每個 repo 的 shelf。worktree 共用 refs，讀到的都相同：只歸給擱置時所在的 worktree；沒有開啟或沒有記錄時依 branch，都不同時歸給第一個 */
async function listByRepo(repos: readonly GitRepository[]): Promise<ShelfInfo[][]> {
  const lists = await Promise.all(repos.map((r) => r.listShelves().catch(() => [] as ShelfInfo[])));
  const branches = await Promise.all(repos.map((r) => (repos.some((o) => o !== r && o.sharedKey === r.sharedKey) ? r.currentBranch() : undefined)));
  return lists.map((list, i) =>
    list.filter((shelf) => {
      const same = repos.map((_, j) => j).filter((j) => repos[j].sharedKey === repos[i].sharedKey);
      return i === (same.find((j) => shelf.worktree === repos[j].worktree) ?? same.find((j) => shelf.branch !== undefined && branches[j] === shelf.branch) ?? same[0]);
    }),
  );
}

/** 掃描各 repo 的 shelf，依 id 合併；新的在前，entries 依 repos 的順序 */
export async function listShelfGroups(repos: readonly GitRepository[]): Promise<ShelfGroup[]> {
  const lists = await oneAtATime(() => listByRepo(repos));
  const groups = new Map<string, ShelfGroup>();
  repos.forEach((repo, i) => {
    for (const shelf of lists[i]) {
      let g = groups.get(shelf.id);
      if (!g) {
        g = { id: shelf.id, name: shelf.name, time: shelf.time, entries: [] };
        groups.set(shelf.id, g);
      }
      if (!g.name) g.name = shelf.name;
      g.time = Math.max(g.time, shelf.time);
      g.entries.push({ root: repo.root, shelf });
    }
  });
  // 同一秒內的多筆：id 以毫秒時間開頭，依 id 由新到舊
  return [...groups.values()].sort((a, b) => b.time - a.time || b.id.localeCompare(a.id));
}

/** 各 repo 使用的 id：共用 refs 的 worktree 會寫到同一個 ref，第二個起改用新的 id，各自成為一筆 */
function idAllocator(id: string): (repo: GitRepository) => string {
  const used = new Set<string>();
  return (repo) => {
    if (used.has(repo.sharedKey)) return newShelfId();
    used.add(repo.sharedKey);
    return id;
  };
}

/** rollbackErrors 記錄放不回工作區的 repo。失敗的 repo 若只留下 stash，以 stashMessage 辨認。 */
export class ShelveError extends Error {
  constructor(
    message: string,
    readonly root: string,
    readonly rollbackErrors: { root: string; error: string }[],
    readonly stashMessage?: string,
  ) {
    super(message);
  }
}

type ShelveItem = { repo: GitRepository; paths: string[]; paired?: string[]; partials?: { path: string; patch: Buffer }[] };
type ShelveOptions = { keepChanges?: boolean; id?: string };

/**
 * 把各 repo 勾選的檔案擱置成同一筆 shelf。沒有任何變更可擱置時 roots 為空。
 * 任何一個 repo 失敗：已擱置的 repo 依相反順序還原（keepChanges 時只刪除 ref），再丟出 ShelveError。
 */
export function shelveAcross(items: readonly ShelveItem[], name: string, opts: ShelveOptions = {}) {
  return oneAtATime(() => shelveEach(items, name, opts));
}

async function shelveEach(items: readonly ShelveItem[], name: string, opts: ShelveOptions) {
  const skipped: string[] = [];
  for (const { repo, paths, partials } of items.slice(1)) {
    try {
      await repo.checkShelveSelection(paths, partials);
    } catch (e) {
      throw new ShelveError(errorText(e), repo.root, []);
    }
  }
  const id = opts.id ?? newShelfId();
  const idFor = idAllocator(id);
  const done: { repo: GitRepository; id: string; restore: () => Promise<void> }[] = [];
  for (const { repo, paths, paired, partials } of items) {
    const repoId = idFor(repo);
    try {
      const progress: ShelveProgress = { skipped };
      const hash = await repo.shelve(repoId, name, paths, opts.keepChanges, partials, paired, progress);
      if (hash) done.push({ repo, id: repoId, restore: progress.restore ?? (() => repo.restoreShelf(hash)) });
    } catch (e) {
      const kept = e instanceof ShelfKeptError;
      const rollbackErrors: { root: string; error: string }[] = kept ? [{ root: repo.root, error: errorText(e.restoreError) }] : [];
      for (const d of [...done].reverse()) {
        try {
          if (!opts.keepChanges) await d.restore();
          await d.repo.dropShelf(d.id);
        } catch (err) {
          rollbackErrors.push({ root: d.repo.root, error: errorText(err) });
        }
      }
      throw new ShelveError(errorText(kept ? e.reason : e), repo.root, rollbackErrors, kept ? e.stashMessage : undefined);
    }
  }
  if (!done.length && skipped.length) throw new ShelveError(skipped.join('\n'), items[0].repo.root, []);
  return { id, roots: done.map((d) => d.repo.root), skipped };
}

interface UnshelveOptions {
  untracked?: ReadonlyMap<string, readonly string[]>;
  paths: ReadonlyMap<string, readonly string[]>;
  remove: boolean;
  overwrite?: ReadonlyMap<string, readonly string[]>;
  label?: string;
}

/**
 * 逐 repo 取回 paths 指定的檔案（rename 要包含新舊路徑）；某個 repo 失敗不影響其他 repo。
 * remove 時，取回的檔案從擱置中移除（有衝突也算已取回：內容已在工作區的衝突標記裡），其餘保留；
 * 失敗（沒有套用任何東西）的 repo、暫存的版本放不回暫存區的檔案不移除。overwrite 是工作區已存在時仍要覆蓋的未追蹤檔案。
 * label 是衝突畫面上「對方」的名稱（預設為擱置名稱）。
 */
export function unshelveAcross(group: ShelfGroup, repoOf: (root: string) => GitRepository | undefined, opts: UnshelveOptions): Promise<UnshelveOutcome[]> {
  return oneAtATime(() => unshelveEach(group, repoOf, opts));
}

// 清理中斷後可改選部分檔案。只有本次成功重建的 ref 能承接未選取的進度。
interface PendingCleanup extends UnshelveProgress {
  /** 已解決的檔案仍可能有手動編輯，不能因索引衝突消失而重新套用。 */
  conflicted: Set<string>;
}
const pendingCleanup = new WeakMap<GitRepository, Map<string, PendingCleanup>>();

async function unshelveEach(group: ShelfGroup, repoOf: (root: string) => GitRepository | undefined, opts: UnshelveOptions): Promise<UnshelveOutcome[]> {
  const outcomes: UnshelveOutcome[] = [];
  const plans: {
    root: string; repo: GitRepository; shelf: ShelfInfo; files: StashFile[];
    paths: string[]; untracked: string[]; skipped: string[]; excluded: string[];
  }[] = [];
  for (const { root, shelf } of group.entries) {
    const selected = opts.paths.get(root);
    const added = opts.untracked?.get(root) ?? [];
    if (!selected || (!selected.length && !added.length)) continue;
    const repo = repoOf(root);
    if (!repo) {
      outcomes.push({ root, ok: false, error: t('Repository not found') });
      continue;
    }
    try {
      const files = await repo.getUnshelveFiles(shelf, false);
      const { paths, untracked, skipped, excluded } = unshelveSelection(files, selected, opts.untracked ? added : undefined);
      if (!paths.length && !untracked.length && skipped.length) {
        outcomes.push({ root, ok: false, error: skipped.join('\n') });
        continue;
      }
      const missing = missingShelfFiles(files, new Set(paths), new Set(untracked));
      if (missing.length) return [{ root, ok: false, error: t('Also select these files: {0}', missing.join(', ')) }];
      plans.push({ repo, root, shelf, paths, untracked, files, skipped, excluded });
    } catch (e) {
      outcomes.push({ root, ok: false, error: errorText(e) });
    }
  }
  for (const { repo, root, shelf, paths, untracked, files, skipped, excluded } of plans) {
    let error: string | undefined;
    const pending = pendingCleanup.get(repo) ?? new Map<string, PendingCleanup>();
    pendingCleanup.set(repo, pending);
    const progress: PendingCleanup = pending.get(shelf.hash) ?? { applied: new Map(), added: new Map(), conflicted: new Set() };
    let nextHash = shelf.hash;
    let applying = false;
    let applied = false;
    let removed: UnshelveOutcome['removed'];
    let stagedKept: string[] = [];
    let untouched: string[] = [];
    try {
      if (progress.conflict) {
        for (const p of progress.conflict.paths) progress.conflicted.add(p);
        progress.conflict = await repo.remainingUnshelveConflict(progress.conflict);
      }
      const changed = await repo.changedSinceUnshelve(progress, paths, untracked);
      for (const p of changed) {
        if (progress.conflicted.has(p) && await repo.hasChangesIn([p])) {
          throw new Error(t('{0}: Commit or discard the conflict resolution before retrying, or delete the shelf.', p));
        }
      }
      for (const p of changed) {
        progress.conflicted.delete(p);
        progress.applied.delete(p);
        progress.added.delete(p);
      }
      if (paths.some((p) => !progress.applied.has(p)) || untracked.some((p) => !progress.added.has(p))) {
        applying = true;
        try {
          await repo.unshelve(shelf, paths, { untracked, progress, overwrite: opts.overwrite?.get(root), label: opts.label ?? group.name });
        } catch (e) {
          if (!(e instanceof ApplyConflictError)) throw e;
          error = errorText(e);
        }
        applying = false;
      }
      // 使用者也可能只捨棄了暫存版本。restoreStaged 會略過已還原的項目。
      stagedKept = paths.length ? await repo.restoreStaged(shelf, paths) : [];
      untouched = files.filter((f) => f.stagedOnly && stagedKept.includes(f.path)).map((f) => f.path);
      let rest = paths;
      if (opts.remove) {
        const changed = await repo.changedSinceUnshelve(progress, paths, untracked);
        if (changed.length) throw new Error(t('Working tree changed during unshelve: {0}', changed.join(', ')));
        rest = paths.filter((p) => !stagedKept.some((k) => k === p || k.startsWith(`${p}/`) || p.startsWith(`${k}/`)));
        removed = rest.length || untracked.length ? await repo.removeFromShelf(group.id, rest, untracked, shelf.hash, (hash) => { nextHash = hash; }) : 'kept';
      }
      for (const p of rest) {
        progress.applied.delete(p);
        progress.conflicted.delete(p);
      }
      for (const p of untracked) progress.added.delete(p);
    } catch (e) {
      const done = [...paths.filter((p) => progress.applied.has(p)), ...untracked.filter((p) => progress.added.has(p))];
      applied = done.length > 0;
      error = [error, errorText(e), applying && applied ? t('Already applied: {0}', done.join(', ')) : ''].filter(Boolean).join('\n');
    }
    pending.delete(shelf.hash);
    if (removed !== 'dropped' && (progress.applied.size || progress.added.size)) pending.set(nextHash, progress);
    const conflict = !!progress.conflict;
    const some = (list: string[]) => (list.length > 0 ? list : undefined);
    outcomes.push({ root, applied: applied || undefined, ok: !conflict && !error, conflict: conflict || undefined, removed, stagedKept: some(stagedKept), untouched: some([...untouched, ...excluded]), skipped: some(skipped), error });
  }
  return outcomes;
}

// ---------- 匯出／匯入 patch ----------

/** 檔名中不能用的字元換成 _ */
function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim() || 'shelf';
}

/** 匯出的檔名：單一 repo 為「<擱置名稱>.patch」，多個 repo 為「<擱置名稱>-<repo 名稱>.patch」 */
export function patchFileName(shelfName: string, repoName: string, multi: boolean): string {
  return multi ? `${safeName(shelfName)}-${safeName(repoName)}.patch` : `${safeName(shelfName)}.patch`;
}

export function patchNames(name: string, repos: string[]): string[] {
  const used = new Set<string>();
  return repos.map((repo) => {
    let file = patchFileName(name, repo, true);
    for (let i = 2; used.has(file.normalize().toLowerCase()); i++) file = patchFileName(`${name}-${i}`, repo, true);
    used.add(file.normalize().toLowerCase());
    return file;
  });
}

/** 只有一個 repo 能套用時才自動決定，檔名經過取代可能重複。 */
export async function matchPatchRepos<T extends { fileName: string; patch: Buffer }>(
  files: readonly T[],
  repos: readonly { repo: GitRepository; name: string }[],
): Promise<(T & { repo?: GitRepository })[]> {
  const out: (T & { repo?: GitRepository })[] = [];
  for (const f of files) {
    const matches: GitRepository[] = [];
    for (const { repo } of repos) {
      if (await repo.patchAppliesToHead(f.patch)) matches.push(repo);
      if (matches.length > 1) break;
    }
    out.push({ ...f, repo: matches.length === 1 ? matches[0] : undefined });
  }
  return out;
}

/** 匯入後的擱置名稱預設：第一個檔名去掉「-<repo 名稱>」與副檔名 */
export function shelfNameFromPatch(fileName: string, repoName?: string): string {
  let base = fileName.replace(/\.(patch|diff)$/i, '');
  if (repoName && base.endsWith(`-${safeName(repoName)}`)) base = base.slice(0, -(safeName(repoName).length + 1));
  return base.trim();
}

/**
 * 把 patch 匯入成同一筆擱置（各 repo 共用 id，不動工作區）。任何一個 repo 失敗時，已匯入的刪除後丟出 ShelveError。
 */
export function importAcross(items: readonly { repo: GitRepository; patches: Buffer[] }[], name: string, opts: { id?: string } = {}): Promise<{ id: string; roots: string[] }> {
  return oneAtATime(() => importEach(items, name, opts.id ?? newShelfId()));
}

async function importEach(items: readonly { repo: GitRepository; patches: Buffer[] }[], name: string, id: string): Promise<{ id: string; roots: string[] }> {
  const idFor = idAllocator(id);
  const done: { repo: GitRepository; id: string }[] = [];
  for (const { repo, patches } of items) {
    const repoId = idFor(repo);
    try {
      if (await repo.importShelf(repoId, name, patches)) done.push({ repo, id: repoId });
    } catch (e) {
      const rollbackErrors: { root: string; error: string }[] = [];
      for (const d of done) {
        try {
          await d.repo.dropShelf(d.id);
        } catch (err) {
          rollbackErrors.push({ root: d.repo.root, error: errorText(err) });
        }
      }
      throw new ShelveError(errorText(e), repo.root, rollbackErrors);
    }
  }
  return { id, roots: done.map((d) => d.repo.root) };
}

export async function renameShelfGroup(group: ShelfGroup, name: string, repoOf: (root: string) => GitRepository | undefined): Promise<void> {
  for (const { root } of group.entries) await repoOf(root)?.renameShelf(group.id, name);
}

export async function dropShelfGroup(group: ShelfGroup, repoOf: (root: string) => GitRepository | undefined, roots?: readonly string[]): Promise<void> {
  for (const { root } of group.entries) {
    if (roots && !roots.includes(root)) continue;
    await repoOf(root)?.dropShelf(group.id);
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
