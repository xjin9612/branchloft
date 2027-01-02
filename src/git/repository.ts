// 單一 git repository 的高階操作（不依賴 vscode，可在 Node 直接測試）
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, promises as fsp, type Stats } from 'node:fs';
import * as path from 'node:path';
import type { ChangedFile, CommitDetails, CommitInfo, DiffHunk, FileStatus, LogFilter, PushPlan, RepoState, ShelfInfo, StashFile, StashInfo, UserInfo, WorkingChange } from '../shared/protocol';
import { t } from '../messages';
import { shelfPaths, unshelveSelection } from '../shared/shelf';
import { pathKey } from './discovery';
import type { LineHunk } from './merge3';
import { runExclusive } from './exclusive';
import { runGit, runGitBuffer, streamGit, GitError, withLockRetry } from './gitRunner';
import {
  anchorPatch,
  buildLogArgs,
  DETAILS_FORMAT,
  findHunks,
  hunkIds,
  LOG_FORMAT,
  isHash,
  looksLikeHash,
  parseDetails,
  parseLogChunk,
  parseNameStatusZ,
  parseRefs,
  parseShortlog,
  parseStatusV2,
  remoteWebUrl,
  parseFileDiff,
  REF_FORMAT,
} from './parsers';

export interface ShelveProgress {
  skipped: string[];
  /** 同檔還有未選的修改時，stash apply 無法撤銷逐段擱置。只在這次跨 repo 操作期間保留原始內容。 */
  restore?: () => Promise<void>;
}

export interface UnshelveProgress {
  applied: Map<string, string>;
  added: Map<string, string>;
  conflict?: ApplyConflictError;
}

interface UnshelveOptions {
  overwrite?: readonly string[];
  label?: string;
  untracked?: readonly string[];
  progress?: UnshelveProgress;
}

interface ConflictSnapshot { stages: string; data?: Buffer }

/** 路徑一律當作字面名稱（[id].tsx、:memo.txt 這類檔名不會被當成 pathspec 樣式） */
const LITERAL = { GIT_LITERAL_PATHSPECS: '1' };

function indexBusy(lock: string): GitError {
  return new GitError(t('Another Git process may be using the index. Wait for it to finish. If the lock remains, confirm that no other Git process is running before you remove this lock file: {0}', lock), null, '');
}

function indexUnavailable(file: string): GitError {
  return new GitError(t('Cannot access the Git index. Check write permissions and whether another application is using this file: {0}', file), null, '');
}

/** Windows 的檔案分享限制也會讓查詢、替換索引或解鎖暫時失敗。 */
function isIndexFileBusy(code: string | undefined): boolean {
  return code === 'EBUSY' || code === 'EACCES' || code === 'EPERM';
}

async function retryIndexFile<T>(file: string, run: () => Promise<T>, acquiring = false): Promise<T> {
  const busy = (e: unknown) => {
    const code = (e as NodeJS.ErrnoException)?.code;
    return (acquiring && code === 'EEXIST') || isIndexFileBusy(code);
  };
  try {
    return await withLockRetry(run, busy);
  } catch (e) {
    if (!busy(e)) throw e;
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw indexBusy(file);
    throw indexUnavailable(file);
  }
}

/** 產生給 git apply 或自行解析的 patch：固定格式，不受使用者的 diff.noprefix、diff.context、textconv 等設定影響 */
const PATCH_ARGS = [
  '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/',
  '--submodule=short', '--inter-hunk-context=0', '-U3',
];
// 提交與索引中的子模組版本必須完整保留，工作區的差異則依 Git 設定顯示。
const TREE_PATCH_ARGS = [...PATCH_ARGS, '--ignore-submodules=none'];

/** Shelf 的 ref 前綴（每筆 refs/branchloft/shelf/<id>） */
const SHELF_REF = 'refs/branchloft/shelf/';
/** stash 訊息中的 shelf 標記：git stash push -m 會存成「On <branch>: shelf:<id> <name>」 */
const SHELF_MARK = /shelf:([0-9A-Za-z_-]+)(?: (.*))?$/s;
/** 擱置的 commit 訊息：標題與 git stash 相同，內文記下所在的 worktree */
const shelfMessage = (subject: string, worktree: string | undefined) => (worktree ? `${subject}\n\nWorktree: ${worktree}` : subject);
const shelfWorktree = (body: string) => /^Worktree: (.+)$/m.exec(body)?.[1];

/** 路徑的各層上層資料夾：a/b/c → a、a/b */
const parentFolders = (p: string) => p.split('/').slice(0, -1).map((_, i, dirs) => dirs.slice(0, i + 1).join('/'));

/** 只計入套用工作區 patch 會移除的舊路徑。複製仍保留來源。 */
function shelfDeletions(files: readonly StashFile[], selected?: ReadonlySet<string>): Set<string> {
  const paths = new Set<string>();
  for (const f of files) {
    if (f.stagedOnly || f.untracked || (selected && !selected.has(f.path))) continue;
    if (f.status === 'D') paths.add(f.path);
    if (f.status === 'R' && f.oldPath && (!selected || selected.has(f.oldPath))) paths.add(f.oldPath);
  }
  return paths;
}

/** 只比對上下層，同一路徑不算衝突。 */
function clashingPaths(paths: readonly string[], other: ReadonlySet<string>): string[] {
  const folders = new Set([...other].flatMap(parentFolders));
  return paths.filter((p) => folders.has(p) || parentFolders(p).some((d) => other.has(d)));
}

/** git diff -U0 的行號轉成從 0 起算的半開區間。空區間的行號指向插入點前一行。 */
function lineRanges(diff: string): LineHunk[] {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => {
    const removed = Number(m[2] ?? 1);
    const added = Number(m[4] ?? 1);
    const a0 = Number(m[1]) - (removed ? 1 : 0);
    const b0 = Number(m[3]) - (added ? 1 : 0);
    return { a0, a1: a0 + removed, b0, b1: b0 + added };
  });
}

/** 把所選範圍外的暫存修改移到新 HEAD。部分重疊且無法按行切開時保留原 index。 */
function combineStaged(staged: string[], committed: string[], changes: LineHunk[], selected: LineHunk[]): Buffer | undefined {
  const result: string[] = [];
  let offset = 0;
  let next = 0;
  let cursor = 0;
  for (const h of changes) {
    const length = h.a1 - h.a0;
    const split = length > 1 && length === h.b1 - h.b0;
    for (let i = 0; i < (split ? length : 1); i++) {
      const start = h.a0 + i;
      const end = split ? start + 1 : h.a1;
      let s = selected[next];
      // 兩側在同一個空隙插入才算重疊，相鄰行的邊界不算。
      while (s && s.a1 <= start && !(s.a0 === start && start === end)) {
        offset = s.b1 - s.a1;
        s = selected[++next];
      }
      if (s && (s.a0 < end || (s.a0 === start && s.a1 === end))) {
        if (s.a0 > start || end > s.a1) return undefined;
        if (h.b1 - h.b0 > length && h.b1 - h.b0 > s.b1 - s.b0) return undefined;
        continue;
      }
      result.push(committed.slice(cursor, start + offset).join(''));
      result.push(staged.slice(h.b0 + i, split ? h.b0 + i + 1 : h.b1).join(''));
      cursor = end + offset;
    }
  }
  result.push(committed.slice(cursor).join(''));
  return Buffer.from(result.join(''), 'latin1');
}

function assertShelfId(id: string): void {
  if (!/^[0-9A-Za-z][0-9A-Za-z_-]{0,63}$/.test(id)) throw new GitError(t('Invalid shelf id: {0}', id), null, '');
}

/** 只接受 repo 內的相對路徑 */
function assertRelPath(p: string): void {
  if (!p || p.startsWith('-') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\0') || p.split(/[\\/]/).includes('..')) {
    throw new GitError(t('Invalid path: {0}', p), null, '');
  }
}

/** 擱置失敗，工作區也放不回去。stashMessage 指出仍留在 stash 清單中的變更。 */
export class ShelfKeptError extends Error {
  constructor(
    readonly reason: unknown,
    readonly restoreError: unknown,
    readonly stashMessage?: string,
  ) {
    super(stashMessage ? t('The changes are in the stash list as "{0}"', stashMessage) : t('Shelving failed and the working tree could not be restored; the changes are kept in the Shelf'));
  }
}

/** 變更已套用到工作區，但這次操作產生了衝突（標記留在檔案中） */
export class ApplyConflictError extends Error {
  constructor(readonly reason: unknown, readonly paths: readonly string[] = []) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

/** 刪到其他程式的 stash 而且放不回清單；訊息附上可以救回的指令 */
class StashLostError extends Error {
  constructor(hash: string) {
    super(t('Another stash was dropped by mistake. Restore it with: git stash store {0}', hash));
  }
}

export class GitRepository {
  private constructor(
    readonly gitPath: string,
    readonly root: string,
    readonly gitDir: string,
    readonly commonDir: string,
    /** 辨識共用同一份 refs 的 worktree；不同路徑（symlink、大小寫）開啟同一個 repo 時相同 */
    readonly sharedKey: string,
  ) {}

  /** 這個 worktree 在 repo 中的名稱（.git/worktrees 底下的資料夾名稱）；主要的 worktree 為「.」 */
  get worktree(): string {
    return path.basename(path.dirname(this.gitDir)) === 'worktrees' ? path.basename(this.gitDir) : '.';
  }

  /** 從任意資料夾找出所屬 repository；不是 git repo 則回傳 undefined */
  static async open(gitPath: string, folder: string): Promise<GitRepository | undefined> {
    return (await GitRepository.locate(gitPath, folder))?.repo;
  }

  /**
   * 找出資料夾所屬的 repository，並回傳該資料夾相對 repo 根目錄的路徑（prefix，'/' 分隔、結尾帶 '/'）。
   * prefix 由 git 計算，經過 symlink／junction／subst 開啟的路徑也正確。
   */
  static async locate(gitPath: string, folder: string): Promise<{ repo: GitRepository; prefix: string } | undefined> {
    try {
      const out = await runGit(gitPath, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', '--show-prefix'], { cwd: folder });
      const [root, gitDir, commonDir, prefix] = out.split('\n').map((s) => s.trim());
      if (!root || !gitDir) return undefined;
      // --git-common-dir 的相對路徑是相對於執行時的 cwd（folder），不是 repo 根目錄
      const common = commonDir ? path.resolve(folder, commonDir) : gitDir;
      const sharedKey = pathKey(await fsp.realpath(common).catch(() => common));
      return { repo: new GitRepository(gitPath, path.normalize(root), path.normalize(gitDir), path.normalize(common), sharedKey), prefix: prefix ?? '' };
    } catch {
      return undefined;
    }
  }

  private run(args: string[], signal?: AbortSignal): Promise<string> {
    return runGit(this.gitPath, args, { cwd: this.root, signal });
  }

  private async tryRun(args: string[]): Promise<string | undefined> {
    try {
      return await this.run(args);
    } catch {
      return undefined;
    }
  }

  /** 儲藏與擱置的讀寫依序執行：兩者都會改動 refs/stash，同一個 repo 的各個 worktree 共用 */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return runExclusive(this.sharedKey, fn);
  }

  async getState(): Promise<RepoState> {
    const [remotesOut, refsOut, headHash, headBranch, userName, userEmail, operation, originUrl, conflicts] = await Promise.all([
      this.tryRun(['remote']),
      this.run(['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags']),
      this.tryRun(['rev-parse', '--verify', '--quiet', 'HEAD']),
      this.tryRun(['symbolic-ref', '--quiet', '--short', 'HEAD']),
      this.tryRun(['config', 'user.name']),
      this.tryRun(['config', 'user.email']),
      this.operationInProgress().catch(() => undefined),
      this.tryRun(['remote', 'get-url', 'origin']),
      this.conflictedPaths().catch(() => [] as string[]),
    ]);
    const remotes = (remotesOut ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
    return {
      root: this.root,
      name: path.basename(this.root),
      head: { hash: headHash?.trim() || undefined, branch: headBranch?.trim() || undefined },
      refs: parseRefs(refsOut, remotes),
      remotes,
      userName: userName?.trim() || undefined,
      userEmail: userEmail?.trim() || undefined,
      operation,
      webUrl: remoteWebUrl(originUrl?.trim()),
      conflicts: conflicts.length || undefined,
    };
  }

  /**
   * 串流讀取 log。onBatch 會收到分批的 commit；第一批較小以加快首屏。
   * @param hasHead HEAD 是否指向 commit（unborn 時為 false）
   */
  async streamLog(
    filter: LogFilter,
    maxCount: number,
    onBatch: (commits: CommitInfo[]) => void,
    signal?: AbortSignal,
    hasHead = true,
    dateOrder = false,
  ): Promise<void> {
    // 搜尋字串像 hash（≥ 7 碼）且確實是某個 commit 的前綴時，先把它放在最前面；
    // 有 branch／User／Paths 篩選時不放，避免出現不符合篩選的 commit
    const text = filter.text.trim();
    const otherFilters = filter.branches.length > 0 || filter.users.length > 0 || filter.paths.length > 0 || !!filter.since || !!filter.until;
    if (looksLikeHash(text) && !otherFilters) {
      const hit = await this.tryRun(['log', '-1', '--no-color', `--format=${LOG_FORMAT}`, `${text}^{commit}`, '--']);
      if (hit) {
        const { commits } = parseLogChunk(hit);
        if (commits.length > 0 && commits[0].hash.toLowerCase().startsWith(text.toLowerCase())) onBatch(commits);
      }
    }

    let buffer = '';
    let pending: CommitInfo[] = [];
    let flushed = 0;
    let lastFlush = Date.now();
    const flush = () => {
      if (pending.length === 0) return;
      flushed += pending.length;
      onBatch(pending);
      pending = [];
      lastFlush = Date.now();
    };

    await streamGit(this.gitPath, buildLogArgs(filter, maxCount, { hasHead, dateOrder }), { cwd: this.root, signal, env: LITERAL }, (chunk) => {
      buffer += chunk;
      const { commits, rest } = parseLogChunk(buffer);
      buffer = rest;
      pending.push(...commits);
      const limit = flushed === 0 ? 300 : 3000;
      if (pending.length >= limit || Date.now() - lastFlush > 150) flush();
    });
    const { commits } = parseLogChunk(buffer + '\x1e');
    pending.push(...commits);
    flush();
  }

  async getDetails(hash: string, signal?: AbortSignal): Promise<CommitDetails> {
    if (!isHash(hash)) throw new GitError(t('Invalid revision: {0}', hash), null, '');
    const out = await this.run(['show', '-s', '--no-color', `--format=${DETAILS_FORMAT}`, hash, '--'], signal);
    const base = parseDetails(out);
    const files = await this.getChangedFiles(base.hash, base.parents, signal);
    return { ...base, root: this.root, files };
  }

  /** 相對第一個 parent 的變更（merge commit 與 IntelliJ 預設一致，顯示對第一個 parent 的差異） */
  async getChangedFiles(hash: string, parents: readonly string[], signal?: AbortSignal): Promise<ChangedFile[]> {
    // 值可能來自 webview：只接受 hash，避免 `--output=…` 之類的選項注入
    if (!isHash(hash) || !parents.every(isHash)) throw new GitError(t('Invalid revision: {0}', hash), null, '');
    const args = ['diff-tree', '-r', '-M', '--ignore-submodules=none', '--no-commit-id', '--name-status', '-z', parents[0] ?? '--root', hash];
    return parseNameStatusZ(await this.run(args, signal));
  }

  async getContainingBranches(hash: string, signal?: AbortSignal): Promise<string[]> {
    if (!isHash(hash)) return [];
    const out = await this.run(['for-each-ref', '--contains', hash, '--format=%(refname:short)%00%(symref)', 'refs/heads', 'refs/remotes'], signal);
    return out
      .split('\n')
      .map((l) => l.split('\0'))
      .filter(([name, symref]) => name && !symref)
      .map(([name]) => name);
  }

  async getUsers(): Promise<UserInfo[]> {
    const out = await this.run(['shortlog', '-sne', '--all']);
    return parseShortlog(out).sort((a, b) => b.count - a.count);
  }

  /** HEAD 中所有目錄（供 Paths 篩選選單） */
  async listDirectories(limit = 20000): Promise<string[]> {
    const out = await this.tryRun(['ls-tree', '-r', '-d', '--name-only', '-z', 'HEAD']);
    return (out ?? '').split('\0').filter(Boolean).slice(0, limit);
  }

  /**
   * 讀取某個 revision 的檔案內容（原始位元組）；不存在時回傳空內容。
   * ref 只接受 commit hash，避免外部 URI 帶入 `--output=…` 這類選項。
   */
  async showFile(ref: string, filePath: string): Promise<Buffer> {
    if (!ref || !isHash(ref) || filePath.includes('\0')) return Buffer.alloc(0);
    try {
      return await runGitBuffer(this.gitPath, ['show', '--no-color', '--textconv', `${ref}:${filePath}`], { cwd: this.root });
    } catch (e) {
      if (e instanceof GitError) return Buffer.alloc(0);
      throw e;
    }
  }

  // ---------- 寫入操作（同步、commit 操作）----------

  /** 執行 git 指令（供操作層使用）；失敗時丟出 GitError，訊息為 git 的 stderr */
  exec(args: string[]): Promise<string> {
    return this.run(args);
  }

  /** 抓取所有 remote（是否 prune 依使用者的 fetch.prune 設定） */
  async fetch(): Promise<void> {
    await this.run(['fetch', '--all']);
  }

  /** 依使用者的 pull.rebase 等設定執行 pull */
  async pull(): Promise<void> {
    await this.run(['pull']);
  }

  /** ancestor 是否為 descendant 的祖先（含自己） */
  private async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    return (await this.tryRun(['merge-base', '--is-ancestor', ancestor, descendant])) !== undefined;
  }

  /**
   * Push 預覽：目前 branch（或 upTo commit）要推到哪裡、會推哪些 commit。
   * 目標預設為 upstream；沒有 upstream 時為 origin（或第一個 remote）上的同名 branch。
   */
  async getPushPlan(opts: { branch?: string; upTo?: string; remote?: string; remoteBranch?: string } = {}, limit = 500): Promise<Omit<PushPlan, 'name'>> {
    const remotes = ((await this.tryRun(['remote'])) ?? '').split('\n').map((s) => s.trim()).filter(Boolean);
    const branch = opts.branch ?? ((await this.tryRun(['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim() || undefined);
    if (opts.branch && !(await this.isValidRefName(opts.branch, 'branch'))) throw new GitError(t('Invalid branch name: {0}', opts.branch), null, '');
    const plan: Omit<PushPlan, 'name'> = { root: this.root, branch, remotes, hasUpstream: false, isNew: false, upTo: opts.upTo, commits: [], total: 0, behind: 0 };
    if (!branch) return { ...plan, problem: 'detached' };
    if (remotes.length === 0) return { ...plan, problem: 'noRemote' };

    const upRemote = (await this.tryRun(['config', '--get', `branch.${branch}.remote`]))?.trim();
    const upMerge = (await this.tryRun(['config', '--get', `branch.${branch}.merge`]))?.trim();
    plan.hasUpstream = !!upRemote && remotes.includes(upRemote) && !!upMerge?.startsWith('refs/heads/');
    const remote = opts.remote && remotes.includes(opts.remote) ? opts.remote : plan.hasUpstream ? upRemote! : remotes.includes('origin') ? 'origin' : remotes[0];
    const remoteBranch = opts.remoteBranch || (plan.hasUpstream && remote === upRemote ? upMerge!.slice('refs/heads/'.length) : branch);
    plan.remote = remote;
    plan.remoteBranch = remoteBranch;
    if (!(await this.isValidRefName(remoteBranch, 'branch'))) return { ...plan, problem: 'error', message: t('Invalid branch name: {0}', remoteBranch) };

    let src = `refs/heads/${branch}`;
    if (opts.upTo) {
      if (!isHash(opts.upTo) || !(await this.isAncestor(opts.upTo, src))) return { ...plan, problem: 'notAncestor' };
      src = opts.upTo;
    }
    src = (await this.run(['rev-parse', '--verify', `${src}^{commit}`])).trim();
    plan.source = src;
    const tracking = `refs/remotes/${remote}/${remoteBranch}`;
    const trackingHash = (await this.tryRun(['rev-parse', '-q', '--verify', tracking]))?.trim();
    plan.isNew = !trackingHash;
    plan.trackingHash = trackingHash ?? '';
    const range = plan.isNew ? [src, '--not', `--remotes=${remote}/*`] : [src, '--not', trackingHash!];
    plan.total = Number((await this.run(['rev-list', '--count', ...range])).trim()) || 0;
    const out = await this.run(['log', `-n${limit}`, '--format=%H%x1f%P%x1f%an%x1f%at%x1f%s%x1e', ...range, '--']);
    plan.commits = out
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [hash, parents, author, at, subject] = r.split('\x1f');
        return { hash, parents: parents ? parents.split(' ') : [], author, authorTime: Number(at), subject: subject ?? '' };
      });
    if (!plan.isNew) plan.behind = Number((await this.run(['rev-list', '--count', trackingHash!, '--not', src])).trim()) || 0;
    return plan;
  }

  /**
   * 以明確的 refspec 推送：`git push <remote> <src>:refs/heads/<remoteBranch>`。
   * src 為 refs/heads/<branch> 或 commit hash（Push All up to Here）。
   * force 一律使用 --force-with-lease：遠端若有本機沒看過的 commit 就拒絕，不提供無保護的 --force。
   * @param opts.force 搭配 lease：預覽時看到的遠端 commit（'' 表示遠端不應該有這個 branch）。
   *   遠端若已不是這個 commit（例如對話框開著時有人推了新 commit 又被 fetch 進來）就拒絕，避免覆蓋沒看過的 commit。
   */
  async pushTo(remote: string, src: string, remoteBranch: string, opts: { force?: boolean; lease?: string; tags?: boolean; setUpstream?: boolean; upstreamBranch?: string } = {}): Promise<void> {
    await this.assertRemote(remote);
    if (!(await this.isValidRefName(remoteBranch, 'branch'))) throw new GitError(t('Invalid branch name: {0}', remoteBranch), null, '');
    const isBranch = src.startsWith('refs/heads/') && (await this.isValidRefName(src.slice('refs/heads/'.length), 'branch'));
    if (!isBranch && !isHash(src)) throw new GitError(t('Invalid push source: {0}', src), null, '');
    if (opts.upstreamBranch && !(await this.isValidRefName(opts.upstreamBranch, 'branch'))) throw new GitError(t('Invalid upstream branch'), null, '');
    const args = ['push'];
    if (opts.force) {
      if (opts.lease !== undefined && opts.lease !== '' && !isHash(opts.lease)) throw new GitError(t('Invalid lease: {0}', opts.lease), null, '');
      args.push(opts.lease !== undefined ? `--force-with-lease=refs/heads/${remoteBranch}:${opts.lease}` : '--force-with-lease');
    }
    if (opts.tags) args.push('--follow-tags');
    // 以 SHA 固定來源時，git push -u 不會設定本機分支的 upstream。
    if (opts.setUpstream && isBranch) args.push('--set-upstream');
    args.push(remote, `${src}:refs/heads/${remoteBranch}`);
    await this.run(args);
    if (opts.upstreamBranch) {
      try {
        await this.run(['branch', `--set-upstream-to=refs/remotes/${remote}/${remoteBranch}`, opts.upstreamBranch]);
      } catch (e) {
        throw new GitError(t('Push succeeded but setting upstream failed: {0}', String(e)), null, '');
      }
    }
  }

  /** 進行中的 cherry-pick／revert／merge／rebase（衝突待解決時） */
  async operationInProgress(): Promise<'cherry-pick' | 'revert' | 'merge' | 'rebase' | undefined> {
    const has = async (ref: string) => (await this.tryRun(['rev-parse', '-q', '--verify', ref])) !== undefined;
    if (await has('CHERRY_PICK_HEAD')) return 'cherry-pick';
    if (await has('REVERT_HEAD')) return 'revert';
    if (await has('MERGE_HEAD')) return 'merge';
    if (existsSync(path.join(this.gitDir, 'rebase-merge')) || existsSync(path.join(this.gitDir, 'rebase-apply'))) return 'rebase';
    return undefined;
  }

  async abortOperation(op: 'cherry-pick' | 'revert' | 'merge' | 'rebase'): Promise<void> {
    await this.run([op, '--abort']);
    await this.cleanupRebaseTemp();
  }

  /** 互動式 rebase 結束後，移除留下的訊息檔 */
  async cleanupRebaseTemp(): Promise<void> {
    if (await this.operationInProgress()) return;
    const names = await fsp.readdir(this.gitDir).catch(() => [] as string[]);
    for (const n of names) if (n.startsWith('branchloft-rebase-')) await fsp.rm(path.join(this.gitDir, n), { recursive: true, force: true });
  }

  /** 解決衝突後繼續（不開編輯器，沿用預設的提交訊息） */
  async continueOperation(op: 'cherry-pick' | 'revert' | 'merge' | 'rebase'): Promise<void> {
    const env = { GIT_EDITOR: 'true' };
    if (op === 'merge') await runGit(this.gitPath, ['commit', '--no-edit'], { cwd: this.root, env });
    else await runGit(this.gitPath, [op, '--continue'], { cwd: this.root, env });
    await this.cleanupRebaseTemp();
  }

  /** 略過目前的 commit（rebase／cherry-pick） */
  async skipOperation(op: 'cherry-pick' | 'rebase'): Promise<void> {
    await runGit(this.gitPath, [op, '--skip'], { cwd: this.root, env: { GIT_EDITOR: 'true' } });
    await this.cleanupRebaseTemp();
  }

  // ---------- 效能 ----------

  /**
   * 寫入 commit-graph（git 自己的索引檔，加快讀取歷史；--changed-paths 另外加快路徑篩選）。
   * 只新增 .git/objects/info 底下的檔案，不改動任何 commit 或工作區。git 2.27 以前沒有 --changed-paths，改用基本的寫法。
   */
  async writeCommitGraph(): Promise<{ changedPaths: boolean }> {
    try {
      await this.run(['commit-graph', 'write', '--reachable', '--changed-paths']);
      return { changedPaths: true };
    } catch (e) {
      if (!(e instanceof GitError) || !/changed-paths|unknown option/i.test(e.message)) throw e;
      await this.run(['commit-graph', 'write', '--reachable']);
      return { changedPaths: false };
    }
  }

  // ---------- 衝突 ----------

  /** 尚未解決的衝突檔案 */
  async conflictedPaths(): Promise<string[]> {
    const out = await this.tryRun(['diff', '--name-only', '--diff-filter=U', '-z']);
    return [...new Set((out ?? '').split('\0').filter(Boolean))];
  }

  /** index 中未合併的路徑；讀取失敗時丟出錯誤 */
  private async unmergedPaths(env?: Record<string, string>): Promise<string[]> {
    const out = await runGit(this.gitPath, ['ls-files', '-u', '-z'], { cwd: this.root, env });
    return [...new Set(out.split('\0').filter(Boolean).map((l) => l.slice(l.indexOf('\t') + 1)))];
  }

  private async conflictSnapshot(p: string) {
    assertRelPath(p);
    await this.checkParents([p]);
    const file = path.join(this.root, p);
    const stat = await this.worktreeStat(p);
    if (stat && !stat.isFile()) throw new GitError(t('Not a regular file: {0}', p), null, '');
    const stages = await runGit(this.gitPath, ['ls-files', '-u', '-z', '--', p], { cwd: this.root, env: LITERAL });
    return { stages, data: stat ? await fsp.readFile(file) : undefined };
  }

  private async checkConflict(p: string, expected: ConflictSnapshot) {
    const now = await this.conflictSnapshot(p);
    if (!now.stages || now.stages !== expected.stages || (now.data ? !expected.data?.equals(now.data) : expected.data)) {
      throw new GitError(t('The conflict changed. Reopen the file before resolving: {0}', p), null, '');
    }
  }

  /** 衝突檔案在 index 中的版本：stage 1（共同祖先）、2（我的）、3（他們的）的 blob */
  private conflictStages(filePath: string, out: string): Map<number, string> {
    const stages = new Map<number, string>();
    for (const rec of out.split('\0')) {
      // <mode> <object> <stage>\t<path>
      const m = /^\d+ ([0-9a-f]+) ([123])\t(.*)$/s.exec(rec);
      if (m && m[3] === filePath) stages.set(Number(m[2]), m[1]);
    }
    return stages;
  }

  /** 衝突檔案的三個版本（原始位元組）；沒有該版本（例如一邊刪除）時為 undefined */
  async conflictVersions(filePath: string): Promise<{ base?: Buffer; ours?: Buffer; theirs?: Buffer; snapshot: ConflictSnapshot }> {
    const snapshot = await this.conflictSnapshot(filePath);
    const stages = this.conflictStages(filePath, snapshot.stages);
    const blob = async (stage: number) => {
      const id = stages.get(stage);
      return id ? runGitBuffer(this.gitPath, ['cat-file', 'blob', id], { cwd: this.root }) : undefined;
    };
    const [base, ours, theirs] = await Promise.all([blob(1), blob(2), blob(3)]);
    return { base, ours, theirs, snapshot };
  }

  /** 合併兩邊的名稱（顯示在三方合併分頁的欄位標題） */
  async conflictLabels(): Promise<{ op?: 'cherry-pick' | 'revert' | 'merge' | 'rebase'; ours: string; theirs: string }> {
    const op = await this.operationInProgress();
    const short = async (ref: string) => ((await this.tryRun(['rev-parse', '--short', ref])) ?? '').trim();
    const name = async (ref: string) => {
      const n = ((await this.tryRun(['name-rev', '--name-only', '--no-undefined', ref])) ?? '').trim();
      return n.replace(/^remotes\//, '') || (await short(ref));
    };
    const subject = async (ref: string) => ((await this.tryRun(['log', '-1', '--format=%h %s', ref, '--'])) ?? '').trim();
    const branch = ((await this.tryRun(['symbolic-ref', '--quiet', '--short', 'HEAD'])) ?? '').trim() || (await short('HEAD'));
    switch (op) {
      case 'merge':
        return { op, ours: branch, theirs: await name('MERGE_HEAD') };
      case 'cherry-pick':
        return { op, ours: branch, theirs: await subject('CHERRY_PICK_HEAD') };
      case 'revert':
        return { op, ours: branch, theirs: await subject('REVERT_HEAD') };
      case 'rebase': {
        let onto = '';
        for (const dir of ['rebase-merge', 'rebase-apply']) {
          onto = (await fsp.readFile(path.join(this.gitDir, dir, 'onto'), 'utf8').catch(() => '')).trim();
          if (onto) break;
        }
        return { op, ours: onto && isHash(onto) ? await name(onto) : await short('HEAD'), theirs: await subject('REBASE_HEAD') };
      }
      default: {
        // 沒有進行中的操作：套用儲藏或取回擱置時的衝突（取回擱置時會留下名稱）
        const shelf = (await fsp.readFile(this.unshelveMarker, 'utf8').catch(() => '')).trim();
        return { op, ours: branch, theirs: shelf || 'stash' };
      }
    }
  }

  /**
   * 整個檔案採用某一邊：該邊有內容時取出並標記為已解決；該邊已刪除時刪除檔案。
   */
  async acceptConflictSide(paths: string[], side: 'ours' | 'theirs', expected?: ConflictSnapshot): Promise<void> {
    const lit = (args: string[]) => runGit(this.gitPath, args, { cwd: this.root, env: LITERAL });
    for (const p of paths) {
      assertRelPath(p);
      const out = await runGit(this.gitPath, ['ls-files', '-u', '-z', '--', p], { cwd: this.root, env: LITERAL });
      const stages = this.conflictStages(p, out);
      const write = stages.has(side === 'ours' ? 2 : 3);
      if (stages.size && !write && await this.blockingParent([p])) {
        // 上層可能是連結。只核對並移除索引內的衝突，不讀寫連結底下的檔案。
        await this.updateIndex(async (env) => {
          const current = await lit(['ls-files', '-u', '-z', '--', p]);
          if (current !== (expected?.stages ?? out) || !(await this.blockingParent([p]))) {
            throw new GitError(t('The conflict changed. Reopen the file before resolving: {0}', p), null, '');
          }
          const zero = '0'.repeat(stages.values().next().value!.length);
          await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { cwd: this.root, env, input: '0 ' + zero + '\t' + p + '\0' });
          return true;
        });
        continue;
      }
      if (expected) await this.checkConflict(p, expected);
      if (stages.size === 0) continue; // 已經解決
      await this.checkParents([p]);
      const stage = side === 'ours' ? 2 : 3;
      if (out.split('\0').some((r) => r.startsWith('160000 ') && r.endsWith(` ${stage}\t${p}`))) {
        // checkout --ours/--theirs 不切換子模組。只在使用者已切到目標版本時標記解決。
        const target = stages.get(stage)!;
        await this.updateIndex(async (env) => {
          if (await lit(['ls-files', '-u', '-z', '--', p]) !== out) {
            throw new GitError(t('The conflict changed. Reopen the file before resolving: {0}', p), null, '');
          }
          await runGit(this.gitPath, ['add', '--', p], { cwd: this.root, env: { ...env, ...LITERAL } });
          if ((await this.indexEntries([p], env)).get(p) !== '160000 ' + target) {
            throw new GitError(t('Skipped submodule {0}. Switch to {1} inside the submodule manually.', p, target), null, '');
          }
          return true;
        });
        continue;
      }
      if (write) {
        await lit(['checkout', `--${side}`, '--', p]);
        await lit(['add', '--', p]);
      } else {
        await lit(['rm', '-q', '-f', '--', p]);
      }
    }
  }

  /** 標記為已解決：以工作區目前的內容為準（檔案已不存在則記為刪除） */
  async markConflictResolved(paths: string[]): Promise<void> {
    for (const p of paths) assertRelPath(p);
    for (let i = 0; i < paths.length; i += 200) {
      await runGit(this.gitPath, ['add', '-A', '--', ...paths.slice(i, i + 200)], { cwd: this.root, env: LITERAL });
    }
  }

  /** 寫入合併結果並標記為已解決 */
  async saveMergeResult(filePath: string, content: Buffer, expected?: ConflictSnapshot): Promise<void> {
    const snapshot = expected ?? await this.conflictSnapshot(filePath);
    const cwd = this.root;
    const blob = (await runGit(this.gitPath, ['hash-object', '-w', '--stdin'], { cwd, input: content })).trim();
    const work = await runGitBuffer(this.gitPath, ['cat-file', '--filters', `--path=${filePath}`, blob], { cwd });
    const file = path.join(cwd, filePath);
    let written = false;
    try {
      await this.updateIndex(async (env) => {
        await this.checkConflict(filePath, snapshot);
        await fsp.writeFile(file, work);
        written = true;
        // Git 會參考 index 內的衝突版本決定是否保留 CRLF，hash-object --path 無法模擬。
        await runGit(this.gitPath, ['add', '-A', '--', filePath], { cwd, env: { ...env, ...LITERAL } });
        const staged = await runGitBuffer(this.gitPath, ['cat-file', 'blob', `:0:${filePath}`], { cwd, env });
        const lf = (b: Buffer) => b.toString('latin1').replace(/\r\n/g, '\n');
        if (!staged.equals(content) && lf(staged) !== lf(content)) {
          throw new GitError(t('Cannot convert the merge result without changing its content: {0}', filePath), null, '');
        }
        return true;
      });
    } catch (e) {
      if (written && (await fsp.readFile(file)).equals(work)) {
        if (snapshot.data) await fsp.writeFile(file, snapshot.data);
        else await fsp.unlink(file);
      }
      throw e;
    }
  }

  /**
   * 互動式 rebase 的 commit 清單：從 base（含）到 HEAD，由舊到新。含 merge commit 時回傳 hasMerges。
   */
  async rebaseCommits(base: string): Promise<{ commits: { hash: string; subject: string; message: string; author: string; authorTime: number }[]; hasMerges: boolean; onBranch: boolean }> {
    if (!isHash(base)) throw new GitError(t('Invalid revision: {0}', base), null, '');
    const onBranch = !!(await this.tryRun(['symbolic-ref', '--quiet', 'HEAD']));
    if (!(await this.isAncestor(base, 'HEAD'))) throw new GitError(t('The commit is not on the current branch'), null, '');
    const parent = (await this.tryRun(['rev-parse', '-q', '--verify', `${base}^`]))?.trim();
    const range = parent ? [`${parent}..HEAD`] : ['HEAD'];
    const merges = (await this.run(['rev-list', '--count', '--merges', ...range])).trim();
    const out = await this.run(['log', '--reverse', '--format=%H%x1f%an%x1f%at%x1f%s%x1f%B%x1e', ...range, '--']);
    const commits = out
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [hash, author, at, subject, message] = r.split('\x1f');
        return { hash, author, authorTime: Number(at), subject, message: (message ?? '').replace(/\s+$/, '') };
      });
    return { commits, hasMerges: merges !== '0', onBranch };
  }

  /**
   * 執行互動式 rebase。entries 由舊到新；action 為 pick／reword／edit／squash／fixup／drop。
   * 以 GIT_SEQUENCE_EDITOR 寫入我們的 todo；reword 以 exec 修改訊息（不開編輯器）；squash 有 message 時以它取代合併後的訊息，否則沿用預設訊息。
   * 遇到衝突或 edit 時 rebase 會停下，回傳 'stopped'。
   */
  async interactiveRebase(base: string, entries: { hash: string; action: 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop'; message?: string }[]): Promise<'done' | 'stopped'> {
    if (!isHash(base) || entries.some((e) => !isHash(e.hash))) throw new GitError(t('Invalid revision'), null, '');
    const ACTIONS = ['pick', 'reword', 'edit', 'squash', 'fixup', 'drop'];
    if (entries.some((e) => !ACTIONS.includes(e.action))) throw new GitError(t('Invalid rebase action'), null, '');
    await this.cleanupRebaseTemp();
    const parent = (await this.tryRun(['rev-parse', '-q', '--verify', `${base}^`]))?.trim();
    const stamp = `${process.pid}-${Date.now()}`;
    const dir = path.join(this.gitDir, `branchloft-rebase-${stamp}`);
    await fsp.mkdir(dir, { recursive: true });
    // git 透過 sh 執行編輯器指令：路徑一律用 '/'，並以單引號包住
    const q = (p: string) => `'${p.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
    const lines: string[] = [];
    let n = 0;
    for (const e of entries) {
      if (e.action === 'drop') {
        lines.push(`drop ${e.hash}`);
        continue;
      }
      const verb = e.action === 'reword' ? 'pick' : e.action;
      lines.push(`${verb} ${e.hash}`);
      if ((e.action === 'reword' || (e.action === 'squash' && e.message !== undefined)) && e.message !== undefined) {
        const file = path.join(dir, `msg-${n++}.txt`);
        await fsp.writeFile(file, e.message, 'utf8');
        // cleanup=whitespace：保留 # 開頭的行（如 #123 issue 編號）
        lines.push(`exec git commit --amend --allow-empty --cleanup=whitespace -q -F ${q(file)}`);
      }
    }
    const todo = path.join(dir, 'todo.txt');
    await fsp.writeFile(todo, `${lines.join('\n')}\n`, 'utf8');
    try {
      // --reschedule-failed-exec：reword 的 exec 失敗（如 commit-msg hook）時，繼續會重新執行而不是略過
      await runGit(this.gitPath, ['rebase', '-i', '--autostash', '--reschedule-failed-exec', ...(parent ? [parent] : ['--root'])], {
        cwd: this.root,
        env: { GIT_SEQUENCE_EDITOR: `cp ${q(todo)}`, GIT_EDITOR: 'true' },
      });
      // edit 停下時 git 以 0 結束
      if (await this.operationInProgress()) return 'stopped';
      await fsp.rm(dir, { recursive: true, force: true });
      return 'done';
    } catch (e) {
      // 停在 edit 或衝突：保留訊息檔（後續的 exec 還會用到），rebase 結束後再清除
      if (await this.operationInProgress()) return 'stopped';
      await fsp.rm(dir, { recursive: true, force: true });
      throw e;
    }
  }

  /** @param mainline merge commit 時以第幾個 parent 為主線（1 起算） */
  async cherryPick(hash: string, mainline?: number): Promise<void> {
    if (!isHash(hash)) throw new GitError(t('Invalid revision: {0}', hash), null, '');
    await this.run(['cherry-pick', ...(mainline ? ['-m', String(mainline)] : []), hash]);
  }

  async revert(hash: string, mainline?: number): Promise<void> {
    if (!isHash(hash)) throw new GitError(t('Invalid revision: {0}', hash), null, '');
    await this.run(['revert', '--no-edit', ...(mainline ? ['-m', String(mainline)] : []), hash]);
  }

  /** 依序 cherry-pick 多個 commit（由舊到新）；中途衝突時停在該 commit，可續做或中止整個序列 */
  async cherryPickMany(hashes: string[]): Promise<void> {
    if (hashes.length === 0 || !hashes.every(isHash)) throw new GitError(t('Invalid revision'), null, '');
    await this.run(['cherry-pick', ...hashes]);
  }

  /** 依序 revert 多個 commit（由新到舊） */
  async revertMany(hashes: string[]): Promise<void> {
    if (hashes.length === 0 || !hashes.every(isHash)) throw new GitError(t('Invalid revision'), null, '');
    await this.run(['revert', '--no-edit', ...hashes]);
  }

  async reset(hash: string, mode: 'soft' | 'mixed' | 'hard'): Promise<void> {
    if (!isHash(hash)) throw new GitError(t('Invalid revision: {0}', hash), null, '');
    await this.run(['reset', `--${mode}`, hash]);
  }

  /** 工作區是否有未提交的變更（含 staged，不含未追蹤檔案） */
  async isDirty(): Promise<boolean> {
    const out = await this.run(['status', '--porcelain', '--untracked-files=no']);
    return out.trim() !== '';
  }

  /** 名稱是否為合法的 branch／tag 名稱（交給 git check-ref-format 判斷） */
  async isValidRefName(name: string, kind: 'branch' | 'tag'): Promise<boolean> {
    // @{-N} 會被 check-ref-format --branch 展開成先前的 branch，不能當作名稱
    if (!name || name.startsWith('-') || name.includes('@{')) return false;
    const args = kind === 'branch' ? ['check-ref-format', '--branch', name] : ['check-ref-format', `refs/tags/${name}`];
    return (await this.tryRun(args)) !== undefined;
  }

  /** 從指定 commit 建立 branch；checkout 時一併切換過去 */
  async createBranch(name: string, start: string, checkout: boolean): Promise<void> {
    if (!(await this.isValidRefName(name, 'branch'))) throw new GitError(t('Invalid branch name: {0}', name), null, '');
    if (!isHash(start)) throw new GitError(t('Invalid revision: {0}', start), null, '');
    await this.run(checkout ? ['checkout', '-b', name, start] : ['branch', name, start]);
  }

  /** 建立 tag；有 message 時為 annotated tag */
  async createTag(name: string, target: string, message?: string): Promise<void> {
    if (!(await this.isValidRefName(name, 'tag'))) throw new GitError(t('Invalid tag name: {0}', name), null, '');
    if (!isHash(target)) throw new GitError(t('Invalid revision: {0}', target), null, '');
    await this.run(message ? ['tag', '-a', '-m', message, name, target] : ['tag', name, target]);
  }

  /**
   * 文字／User 篩選時的簡化 graph：對每個符合的 commit 找出「最近的符合祖先」當作 parent
   * （不經過其他符合的 commit），讓篩選結果仍可畫出分支連線（對應 IntelliJ 篩選下的虛線連線）。
   * @param matched 符合篩選的 commit
   * @returns hash → 簡化後的 parent；超過 maxCount 而無法判斷時回傳 undefined
   */
  async simplifiedParents(filter: LogFilter, matched: ReadonlySet<string>, maxCount: number, signal?: AbortSignal, hasHead = true): Promise<Map<string, string[]> | undefined> {
    const args = buildLogArgs({ ...filter, text: '', users: [] }, maxCount + 1, { hasHead, graphParents: true }).map((a) => (a.startsWith('--format=') ? '--format=%H %P' : a));
    const out = await runGit(this.gitPath, args, { cwd: this.root, signal, env: LITERAL });
    const lines = out.split('\n').filter(Boolean);
    if (lines.length > maxCount) return undefined;
    const CAP = 4;
    const frontier = new Map<string, string[]>();
    const result = new Map<string, string[]>();
    const union = (parents: string[]): string[] => {
      if (parents.length === 1) return frontier.get(parents[0]) ?? [];
      const set = new Set<string>();
      for (const p of parents) for (const f of frontier.get(p) ?? []) if (set.size < CAP) set.add(f);
      return [...set];
    };
    // 由舊到新（parent 先於 child）
    for (let i = lines.length - 1; i >= 0; i--) {
      const [hash, ...parents] = lines[i].split(' ');
      const reach = union(parents);
      if (matched.has(hash)) {
        result.set(hash, reach);
        frontier.set(hash, [hash]);
      } else {
        frontier.set(hash, reach);
      }
    }
    return result;
  }

  // ---------- 工作區變更與提交（提交視窗） ----------

  /** 工作區相對 HEAD 的變更、未追蹤檔案，以及（選用）已忽略的檔案 */
  async getWorkingChanges(includeIgnored = false, signal?: AbortSignal): Promise<WorkingChange[]> {
    const args = ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--find-renames'];
    if (includeIgnored) args.push('--ignored=matching');
    const changes = parseStatusV2(await runGit(this.gitPath, args, { cwd: this.root, signal, env: { GIT_OPTIONAL_LOCKS: '0' } }));
    for (const c of changes) {
      if (c.kind !== 'conflict') continue;
      const stat = await this.worktreeStat(await this.blockingParent([c.path]) ?? c.path);
      if (stat) c.version += ` ${stat.ino} ${stat.ctimeMs} ${stat.mtimeMs} ${stat.size}`;
    }
    return changes;
  }

  /** HEAD 的 commit hash；尚未有任何 commit 時為 undefined */
  async headHash(): Promise<string | undefined> {
    return (await this.tryRun(['rev-parse', '-q', '--verify', 'HEAD^{commit}']))?.trim() || undefined;
  }

  async lastCommitMessage(): Promise<string> {
    return ((await this.tryRun(['log', '-1', '--format=%B'])) ?? '').replace(/\s+$/, '');
  }

  /** 檔案相對 HEAD 的 diff（各段 hunk），用於逐段選取提交 */
  async fileDiff(filePath: string): Promise<{ header: string[]; hunks: DiffHunk[] }> {
    return parseFileDiff((await this.rawFileDiff(filePath)).toString('utf8'));
  }

  /**
   * 原始位元組的 diff：組 patch 時以 latin1 拆行再轉回 Buffer，非 UTF-8 的檔案（Big5 等）才不會被改壞。
   */
  async rawFileDiff(filePath: string): Promise<Buffer> {
    assertRelPath(filePath);
    const head = await this.headHash();
    return runGitBuffer(
      this.gitPath,
      ['-c', 'diff.suppressBlankEmpty=false', 'diff', ...PATCH_ARGS, '--full-index', head ?? '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '--', filePath],
      { cwd: this.root, env: LITERAL },
    );
  }

  /**
   * 提交勾選的變更（對應 IntelliJ 提交視窗）：以暫時的 index 只放入勾選的內容，
   * 不會動到使用者在內建原始檔控制暫存（stage）的其他檔案。
   * @param full 整個檔案提交的路徑（含未追蹤檔案；rename 為新路徑）
   * @param removed 只提交刪除的路徑（刪除的檔案、rename 的舊路徑）：同名的新檔或資料夾沒有勾選，不能一起提交
   * @param patches 只提交部分 hunk 的檔案：套用在 HEAD 上的 patch
   */
  async commitSelected(opts: { full: string[]; removed?: string[]; patches: { path: string; patch: Buffer }[]; message: string; amend?: boolean; expectedHead?: string; signOff?: boolean; noVerify?: boolean }): Promise<{ head: string; indexError?: string }> {
    if (!opts.message.trim()) throw new GitError(t('Commit message is empty'), null, '');
    const removed = (opts.removed ?? []).filter((p) => !opts.full.includes(p));
    for (const p of [...opts.full, ...removed, ...opts.patches.map((x) => x.path)]) assertRelPath(p);
    await this.waitForIndex();
    // merge／cherry-pick／revert 進行中時，只提交部分檔案會把另一邊的變更從歷史中丟掉
    const op = await this.operationInProgress();
    if (op && op !== 'rebase') throw new GitError(t('A {0} is in progress. Finish it with Continue (commits all resolved changes) or abort it first.', op), null, '');
    const tmpIndex = path.join(this.gitDir, `branchloft-index-${process.pid}-${Date.now()}`);
    const msgFile = path.join(this.gitDir, `branchloft-msg-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: tmpIndex, ...LITERAL };
    const git = (args: string[], input?: Buffer) => runGit(this.gitPath, args, { cwd: this.root, env, input });
    try {
      const head = await this.headHash();
      // 暫時 index 從 HEAD 開始（amend 時也是：新的 commit = HEAD 的內容 + 勾選的變更）
      await git(head ? ['read-tree', head] : ['read-tree', '--empty']);
      // 一次加太多路徑時分批，避免超過命令列長度上限
      for (let i = 0; i < removed.length; i += 200) await git(['update-index', '--force-remove', '--', ...removed.slice(i, i + 200)]);
      const touched = [...opts.full, ...opts.patches.map((p) => p.path)];
      const selected = new Set([...touched, ...removed]);
      const roots = [...new Set([...selected].map((p) => p.split('/')[0]))];
      const staged = await this.indexEntries(roots);
      const tracked: string[] = [];
      const other: string[] = [];
      const originals = head ? await this.treeEntries(head, opts.full) : new Map<string, string>();
      for (const p of opts.full) {
        const stat = await this.worktreeStat(p);
        if (!stat && originals.has(p) && !staged.has(p)) {
          await git(['update-index', '--force-remove', '--', p]);
          removed.push(p);
          continue;
        }
        if (!stat || (stat.isDirectory() && !staged.get(p)?.startsWith('160000 '))) {
          const message = t('The file is missing or has become a folder. Review the changes: {0}.', p);
          const advice = staged.has(p) ? ' ' + t('Save the staged version elsewhere before unstaging it.') : '';
          throw new GitError(message + advice, null, '');
        }
        (staged.has(p) ? tracked : other).push(p);
      }
      for (const paths of [tracked, other]) {
        for (let i = 0; i < paths.length; i += 200) await git(['add', '-A', ...(paths === tracked ? ['-f'] : []), '--', ...paths.slice(i, i + 200)]);
      }
      for (const p of opts.patches) await git(['apply', '--cached', '--recount', '--whitespace=nowarn', '-'], anchorPatch(p.patch, 'old'));
      // git commit 會寫入子模組版本，即使使用者的 diff 設定隱藏了它。
      const changed = (await git(['diff', '--cached', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', '--'])).split('\0').filter(Boolean);
      const extra = changed.filter((p) => !selected.has(p));
      if (extra.length) throw new GitError(t('Also select the required deletions: {0}', extra.join(', ')), null, '');
      const writing = new Set([...tracked, ...other, ...opts.patches.map((p) => p.path)]);
      const parents = new Set([...writing].flatMap(parentFolders));
      const blocked = (p: string) => !selected.has(p) && (parents.has(p) || parentFolders(p).some((q) => writing.has(q)));
      const hidden = [...staged.keys()].filter(blocked);
      if (hidden.length) throw new GitError(t('Save the staged versions elsewhere before unstaging these files: {0}', hidden.join(', ')), null, '');
      if (head && !opts.amend && !changed.length) {
        throw new GitError(t('The selected files match the last commit. There is nothing to commit.'), null, '');
      }
      await fsp.writeFile(msgFile, opts.message, 'utf8');
      // cleanup=whitespace（-F 的預設）：保留 # 開頭的行，如 #123 issue 編號
      const args = ['commit', '--quiet', '--cleanup=whitespace', '-F', msgFile];
      if (opts.amend) args.push('--amend');
      if (opts.signOff) args.push('--signoff');
      if (opts.noVerify) args.push('--no-verify');
      if (!head || opts.amend) args.push('--allow-empty');
      // 暫時索引不會受真正的 index.lock 阻擋。準備期間取得的鎖定也須等到解除。
      const waited = await this.waitForIndex();
      const expected = opts.amend ? opts.expectedHead : undefined;
      if ((expected && head !== expected) || ((waited || expected) && (await this.headHash()) !== head)) {
        throw new GitError(opts.amend ? t('HEAD changed. Select the commit to amend again.') : t('{0} changed while committing. Try again.', 'HEAD'), null, '');
      }
      await git(args);
      const newHead = (await this.headHash()) ?? '';
      let indexError: string | undefined;
      try {
        const conflicts = new Set<string>();
        const after = await this.treeEntries(newHead, touched);
        const before = head ? await this.treeEntries(head, opts.patches.map((p) => p.path)) : new Map<string, string>();
        for (const { path: p } of opts.patches) {
          const entry = staged.get(p);
          if (entry === before.get(p)) continue;
          const merged = entry && await this.rebaseStaged(entry, before.get(p), after.get(p));
          if (merged) after.set(p, merged);
          else conflicts.add(p);
        }
        if (selected.size) await this.updateIndex(async (env) => {
          const current = await this.indexEntries(roots, env);
          for (const p of selected) if (staged.get(p) !== current.get(p)) conflicts.add(p);
          const drop = removed.filter((p) => !conflicts.has(p));
          for (const p of drop) current.delete(p);
          const folders = new Set([...current.keys()].flatMap(parentFolders));
          // update-index 會直接取代擋住路徑的項目，寫入前需再次檢查。
          const input = drop.map((p) => `0 ${'0'.repeat(newHead.length)}\t${p}\0`);
          for (const p of writing) {
            if (conflicts.has(p)) continue;
            const entry = after.get(p);
            if (!entry || folders.has(p) || parentFolders(p).some((q) => current.has(q))) conflicts.add(p);
            else input.push(`${entry}\t${p}\0`);
          }
          if (!input.length) return false;
          await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { cwd: this.root, env, input: input.join('') });
          return true;
        });
        if (conflicts.size) indexError = t('Staged changes kept. Review: {0}', [...conflicts].join(', '));
      } catch (e) {
        indexError = t('The commit succeeded, but the index was not updated. Committing the staged changes could undo this commit. Review git diff --cached, save any staged work you need, then run git restore --staged -- <path> only for the reverse changes. {0}', e instanceof Error ? e.message : String(e));
      }
      return { head: newHead, indexError };
    } finally {
      for (const f of [tmpIndex, msgFile, `${tmpIndex}.lock`]) if (existsSync(f)) await fsp.rm(f, { force: true });
    }
  }

  /**
   * 捨棄變更（Rollback）：已追蹤的檔案還原成 HEAD 的內容；新增（已加入 index）的檔案移出 index，保留檔案本身。
   */
  async rollback(items: { path: string; oldPath?: string; status: FileStatus; kind: string }[]): Promise<string[]> {
    const head = await this.headHash();
    const added = items.filter((x) => x.kind === 'changed' && x.status === 'A').map((x) => x.path);
    const tracked = items.filter((x) => (x.kind === 'changed' || x.kind === 'conflict') && x.status !== 'A').flatMap((x) => (x.oldPath ? [x.path, x.oldPath] : [x.path]));
    for (const p of [...added, ...tracked]) assertRelPath(p);
    const lit = (args: string[]) => runGit(this.gitPath, args, { cwd: this.root, env: LITERAL });
    await this.checkParents([...added, ...tracked]);
    // git restore 會刪除占用同名路徑的資料夾，包含未追蹤的檔案
    const folders = head ? await this.replacedByFolder(tracked) : [];
    if (folders.length > 0) throw new GitError(t('A folder with the same name is in the way: {0}. Move its files first.', folders.join(', ')), null, '');
    // 已暫存為刪除（或改名前）的路徑又建立了新檔：restore 會覆寫它
    const recreated = head ? await this.recreated(tracked) : [];
    if (recreated.length > 0) throw new GitError(t('A new file with the same name is in the way: {0}. Move it first.', recreated.join(', ')), null, '');
    const inHead = head ? await this.treeEntries(head, tracked) : new Map<string, string>();
    const restore = tracked.filter((p) => inHead.has(p));
    const inIndex = await this.indexEntries([...new Set(tracked.map((p) => p.split('/')[0]))]);
    const extras = tracked.filter((p) => !inHead.has(p) && inIndex.has(p));
    const removing = [...added, ...extras];
    const unstaging = new Set(added);
    const blocked = clashingPaths([...inIndex.keys()].filter((p) => !unstaging.has(p)), new Set(restore));
    if (blocked.length) throw new GitError(t('Rollback would replace staged files: {0}', blocked.join(', ')), null, '');
    for (let i = 0; i < removing.length; i += 200) await lit(['rm', '-n', '-q', '--cached', '--', ...removing.slice(i, i + 200)]);
    const completed: string[] = [];
    const hints: string[] = [];
    const apply = async (args: string[]) => {
      await lit(args);
      const paths = args.slice(args.indexOf('--') + 1);
      completed.push(args[0] === 'rm' ? t('Unstaged: {0}', paths.join(', ')) : t('Restored: {0}', paths.join(', ')));
    };
    try {
      for (let i = 0; i < added.length; i += 200) await apply(['rm', '-q', '--cached', '--', ...added.slice(i, i + 200)]);
      if (!head) return hints;
      for (let i = 0; i < restore.length; i += 200) {
        const batch = restore.slice(i, i + 200);
        await apply(['restore', '--source', head, '--staged', '--worktree', '--no-recurse-submodules', '--', ...batch]);
        const modules = batch.filter((p) => inHead.get(p)?.startsWith('160000 '));
        if (!modules.length) continue;
        // 只比對子模組目前的提交與剛還原的索引，忽略子模組內部的檔案修改。
        const changed = await lit(['diff-files', '--ignore-submodules=dirty', '--diff-filter=M', '--name-only', '-z', '--', ...modules]);
        for (const p of changed.split('\0').filter(Boolean)) {
          hints.push(t('Switch to {1} inside submodule {0} manually.', p, inHead.get(p)!.slice(7)));
        }
      }
      for (let i = 0; i < extras.length; i += 200) {
        const batch = extras.slice(i, i + 200);
        await apply(['rm', '-q', '--cached', '--', ...batch]);
        for (const p of batch) {
          if (inIndex.get(p)?.startsWith('160000 ')) continue;
          await fsp.rm(path.join(this.root, p), { force: true });
          completed.push(t('Removed: {0}', p));
        }
      }
    } catch (e) {
      if (!completed.length) throw e;
      throw new GitError(t('Rollback partially completed. Review the remaining changes before retrying.\n{0}\n{1}', [...completed, ...hints].join('\n'), String(e)), null, '');
    }
    return hints;
  }

  private async worktreeStat(p: string) {
    return fsp.lstat(path.join(this.root, p)).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      return undefined;
    });
  }

  private async blockingParent(paths: readonly string[]): Promise<string | undefined> {
    for (const parent of new Set(paths.flatMap(parentFolders))) {
      const stat = await this.worktreeStat(parent);
      if (stat && !stat.isDirectory()) return parent;
    }
    return undefined;
  }

  /** restore 會移除擋在上層的檔案，包含未追蹤的檔案和連結。 */
  private async checkParents(paths: readonly string[]): Promise<void> {
    const parent = await this.blockingParent(paths);
    if (parent) throw new GitError(t('Move the file blocking this folder first: {0}', parent), null, '');
  }

  /** paths 中在 HEAD 有、暫存區沒有，工作區卻有未追蹤檔案的 */
  private async recreated(paths: readonly string[]): Promise<string[]> {
    const [head, index] = await Promise.all([this.treeEntries('HEAD', paths), this.indexEntries(paths)]);
    const stat = (p: string) => this.worktreeStat(p);
    const found: string[] = [];
    for (const p of paths) {
      if (!head.has(p) || index.has(p)) continue;
      const s = await stat(p);
      if (!s || s.isDirectory()) continue;
      // 只改大小寫的改名，在不分大小寫的檔案系統上看到的是改名後的檔案
      const renamed = [...index.keys()].find((q) => q.toLowerCase() === p.toLowerCase());
      if (renamed && (await stat(renamed))?.ino === s.ino) continue;
      found.push(p);
    }
    return found;
  }

  /** paths 中在 HEAD 是檔案、工作區已換成同名資料夾而且裡面有東西的 */
  private async replacedByFolder(paths: readonly string[]): Promise<string[]> {
    const folders: string[] = [];
    for (const p of paths) {
      const names = (await this.worktreeStat(p))?.isDirectory() ? await fsp.readdir(path.join(this.root, p)) : undefined;
      if (names && names.length > 0) folders.push(p);
    }
    if (folders.length === 0) return [];
    const head = await this.treeEntries('HEAD', folders);
    // submodule（mode 160000）本來就是資料夾
    return folders.filter((p) => head.has(p) && !head.get(p)!.startsWith('160000 '));
  }

  // ---------- Stash ----------

  /** 回傳是否等過鎖定。等待期間其他 Git 程序可能改變 HEAD。 */
  private async waitForIndex(): Promise<boolean> {
    const lock = path.join(this.gitDir, 'index.lock');
    let failure: GitError | undefined;
    await withLockRetry(async () => {
      try {
        await fsp.lstat(lock);
        failure = indexBusy(lock);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        if (!isIndexFileBusy(code)) throw e;
        failure = indexUnavailable(lock);
      }
      throw failure;
    }, (e) => e === failure);
    return !!failure;
  }

  private assertStash(hash: string): void {
    if (!isHash(hash)) throw new GitError(t('Invalid stash: {0}', hash), null, '');
  }

  async listStashes(): Promise<StashInfo[]> {
    return this.exclusive(() => this.readStashes().catch(() => []));
  }

  private async readStashes(): Promise<StashInfo[]> {
    const out = await this.run(['stash', 'list', '--format=%gd%x1f%H%x1f%P%x1f%ct%x1f%gs%x1e']);
    return out
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [ref, hash, parents, ct, message = ''] = r.split('\x1f');
        const branch = /^(?:WIP on|On) ([^:]+):/.exec(message)?.[1];
        return { ref, hash, parents: parents ? parents.split(' ') : [], time: Number(ct), message, branch: branch === '(no branch)' ? undefined : branch };
      });
  }

  /** stash（或 shelf）的檔案：已追蹤檔案相對 stash 當時的 HEAD（parent 1），加上 -u 存入的未追蹤檔案（parent 3） */
  async getStashFiles(stash: Pick<StashInfo, 'hash' | 'parents'>): Promise<StashFile[]> {
    const files: StashFile[] = await this.getChangedFiles(stash.hash, stash.parents.slice(0, 1));
    const untrackedCommit = stash.parents[2];
    if (untrackedCommit && isHash(untrackedCommit)) {
      const out = await this.run(['ls-tree', '-r', '-z', '--name-only', untrackedCommit]);
      for (const p of out.split('\0').filter(Boolean)) files.push({ status: 'A', path: p, untracked: true });
    }
    return files;
  }

  /** 擱置的檔案；比 getStashFiles 多列出只有暫存的版本有變更的檔案，否則使用者看不到也取不回 */
  async getShelfFiles(shelf: Pick<ShelfInfo, 'hash' | 'parents'>): Promise<StashFile[]> {
    const files = await this.getStashFiles(shelf);
    const listed = new Set(files.filter((f) => !f.untracked).flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])));
    const out = await this.run(['diff', '--ignore-submodules=none', '--name-status', '--no-renames', '-z', shelf.parents[0], shelf.parents[1]]);
    return [...files, ...parseNameStatusZ(out).filter((f) => !listed.has(f.path)).map((f) => ({ ...f, stagedOnly: true }))];
  }

  /** 比較兩種索引檢視，連工作區已刪除的 git add -N 項目也能辨識。 */
  private async intentToAdd(): Promise<string[]> {
    // 新路徑只在顯示標記時列為 A，HEAD 已有的路徑只在隱藏標記時列為 D。
    const changes = async (flag: string) => (await this.run([
      'diff', '--cached', '--ignore-submodules=none', '--no-renames', '--diff-filter=AD', '--name-only', '-z', flag, '--',
    ])).split('\0').filter(Boolean);
    const intent = new Set(await changes('--ita-visible-in-index'));
    for (const p of await changes('--ita-invisible-in-index')) {
      if (!intent.delete(p)) intent.add(p);
    }
    return [...intent];
  }

  private checkIntent(intent: string[], paths?: readonly string[]): void {
    const selected = new Set(paths);
    const blocked = paths ? [...intent.filter((p) => selected.has(p)), ...clashingPaths(intent, selected)] : intent;
    if (blocked.length) throw new GitError(t('Files marked with git add -N: {0}. Run git add or git restore --staged on these files first.', blocked.join(', ')), null, '');
  }

  /** 暫存目前變更；includeUntracked 時一併存入未追蹤檔案（-u） */
  async stashPush(message: string, includeUntracked: boolean, keepIndex = false): Promise<void> {
    const args = ['stash', 'push'];
    if (includeUntracked) args.push('--include-untracked');
    if (keepIndex) args.push('--keep-index');
    if (message.trim()) args.push('-m', message.trim());
    await this.exclusive(async () => {
      await this.waitForIndex();
      this.checkIntent(await this.intentToAdd());
      await this.run(args);
    });
  }

  /** 套用 stash；pop 時成功後刪除；index 時同時還原 staged 狀態。有衝突時保留 stash，丟出 ApplyConflictError */
  async stashApply(hash: string, opts: { pop?: boolean; index?: boolean } = {}): Promise<void> {
    this.assertStash(hash);
    await this.exclusive(async () => {
      await this.waitForIndex();
      this.checkIntent(await this.intentToAdd());
      await this.clearUnshelveMarker();
      const before = await this.unmergedPaths();
      const index = opts.index ? (await this.tryRun(['write-tree']))?.trim() : undefined;
      try {
        await this.run(['stash', 'apply', ...(opts.index ? ['--index'] : []), hash]);
      } catch (e) {
        // --index 套不上時 git 已把暫存區重設為 HEAD：放回使用者原本暫存的內容
        if (index && (await this.unmergedPaths()).length === 0) await this.run(['read-tree', index]);
        throw (await this.unmergedPaths()).some((p) => !before.includes(p)) ? new ApplyConflictError(e) : e;
      }
      if (opts.pop) await this.dropStash(hash);
    });
  }

  async stashDrop(hash: string): Promise<void> {
    this.assertStash(hash);
    await this.exclusive(() => this.dropStash(hash));
  }

  /**
   * 從 stash 清單刪除這個 commit；已不在清單中時不做任何事。
   * git 只能依 stash@{n} 刪除，其他程序同時存取時編號會位移：刪到別筆就放回清單再重試。
   */
  private async dropStash(hash: string): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const entry = (await this.readStashes()).find((s) => s.hash === hash);
      if (!entry) return;
      const dropped = /[0-9a-f]{40,64}/.exec(await this.run(['stash', 'drop', entry.ref]))?.[0];
      if (!dropped || dropped === hash) return;
      try {
        const message = (await this.run(['log', '-1', '--format=%B', dropped])).trim();
        await this.run(['stash', 'store', '-m', message, dropped]);
      } catch {
        throw new StashLostError(dropped);
      }
    }
    throw new GitError(t('The stash list keeps changing; the entry was not dropped'), null, '');
  }

  /** 刪除指定的多筆 stash（其他的保留） */
  async stashDropAll(hashes: readonly string[]): Promise<void> {
    hashes.forEach((h) => this.assertStash(h));
    await this.exclusive(async () => {
      for (const h of hashes) await this.dropStash(h);
    });
  }

  /** 從 stash 建立 branch（以 stash 當時的 commit 為起點），成功後刪除該 stash */
  async stashBranch(name: string, hash: string): Promise<void> {
    this.assertStash(hash);
    if (!(await this.isValidRefName(name, 'branch'))) throw new GitError(t('Invalid branch name: {0}', name), null, '');
    await this.exclusive(async () => {
      await this.waitForIndex();
      await this.run(['stash', 'branch', name, hash]);
      await this.dropStash(hash);
    });
  }

  // ---------- Shelf ----------

  /** 跨 repo 擱置須在第一個 repo 移動檔案前檢查。 */
  async checkShelveSelection(paths: readonly string[], partials: readonly { path: string }[] = [], changes?: readonly WorkingChange[]) {
    if (!changes) await this.waitForIndex();
    const all = [...new Set([...paths, ...partials.map((p) => p.path)])];
    for (const p of all) assertRelPath(p);
    const { blocked, skipped } = await this.shelfSubmodules(all);
    if (blocked.length) {
      throw new GitError(t('The Shelf does not support submodule changes. Deselect these paths and commit them instead: {0}', blocked.join(', ')), null, '');
    }
    const intent = await this.intentToAdd();
    this.checkIntent(intent, all);
    const selected = new Set(paths);
    const nested = new Map<string, string>();
    const checked = new Set<string>();
    const blocking = new Set<string>();
    for (const p of paths) {
      for (const parent of parentFolders(p)) {
        if (selected.has(parent)) nested.set(parent, p);
        if (checked.has(parent)) continue;
        checked.add(parent);
        const stat = await this.worktreeStat(parent);
        if (!stat || stat.isDirectory()) continue;
        if (!stat.isFile()) throw new GitError(t('Move the file blocking this folder first: {0}', parent), null, '');
        if (!selected.has(parent)) {
          throw new GitError(t('Cannot shelve {0}. Also select {1}, or move it first if it is ignored', p, parent), null, '');
        }
        blocking.add(parent);
      }
    }
    if (!checked.size) return { intent, skipped };
    const current = changes ?? await this.getWorkingChanges();
    const removed = new Map<string, string>();
    for (const c of current) {
      if (c.status === 'D') removed.set(c.path, c.path);
      if (c.status === 'R' && c.oldPath) removed.set(c.oldPath, c.path);
    }
    for (const c of current) {
      // 未追蹤子檔另存於第三個 parent，不會改動追蹤樹中的上層檔案。
      if (c.kind !== 'changed' || !selected.has(c.path) || (c.status !== 'A' && c.status !== 'R')) continue;
      for (const parent of parentFolders(c.path)) {
        if (blocking.has(parent)) {
          throw new GitError(t('Move {0} before shelving the staged file {1}.', parent, c.path), null, '');
        }
        const destination = removed.get(parent);
        if (destination && (!selected.has(parent) || !selected.has(destination))) {
          const item = destination === parent ? parent : `${parent} -> ${destination}`;
          throw new GitError(t('Cannot shelve {0} separately. Also select {1}', c.path, item), null, '');
        }
      }
      const child = nested.get(c.path);
      // stash 會把新增或改名目的檔寫入工作區樹，取回時會擋住同名目錄。
      if (child && (await this.worktreeStat(c.path))?.isDirectory()) {
        throw new GitError(t('Cannot shelve the staged file and its nested file together: {0}, {1}', c.path, child), null, '');
      }
    }
    return { intent, skipped };
  }

  /**
   * 把指定路徑的變更（含未追蹤檔案）擱置成一筆 shelf，並從工作區移除；keepChanges 時工作區保留原樣。
   * partials 是只擱置部分段落的檔案（相對 HEAD 的 patch）。paired 是明確同選刪除及同名未追蹤檔案的路徑。
   * 整個檔案的部分用 git stash push 產生 commit，再搬到自己的 ref、從 stash 清單移除。沒有可擱置的變更時回傳 undefined。
   * 變更離開工作區後的步驟失敗時還原工作區、不留擱置；連還原都失敗時保留擱置，丟出 ShelfKeptError。
   */
  async shelve(id: string, name: string, paths: string[], keepChanges = false, partials: { path: string; patch: Buffer }[] = [], paired: string[] = [], progress?: ShelveProgress): Promise<string | undefined> {
    assertShelfId(id);
    if (paths.length === 0 && partials.length === 0) return undefined;
    return this.exclusive(async () => {
      await this.waitForIndex();
      return this.shelveNow(id, name, paths, keepChanges, partials, paired, progress);
    });
  }

  private async shelveNow(id: string, name: string, paths: string[], keepChanges: boolean, partials: { path: string; patch: Buffer }[], paired: string[], progress?: ShelveProgress): Promise<string | undefined> {
    const message = `shelf:${id} ${name.trim()}`.trim();
    const changes = paths.length ? await this.getWorkingChanges() : [];
    const { intent, skipped } = await this.checkShelveSelection(paths, partials, changes);
    if (skipped.size) {
      const hint = [...skipped.values()].join('\n');
      progress?.skipped.push(hint);
      paths = paths.filter((p) => !skipped.has(p));
      partials = partials.filter((p) => !skipped.has(p.path));
      paired = paired.filter((p) => !skipped.has(p));
      if (!paths.length && !partials.length) {
        if (!progress) throw new GitError(hint, null, '');
        return undefined;
      }
    }
    if (!keepChanges) for (const p of partials) await this.currentHunks(p);

    /** 還在 stash 清單中的那一筆；確認變更已存進擱置或已放回工作區後才刪除 */
    let stashed: string | undefined;
    /** 已離開工作區的整個檔案部分 */
    let full: string | undefined;
    let hash: string | undefined;
    let saved = false;
    let lookupError: unknown;
    let restoreError: unknown;
    const replaced: string[] = [];
    const selected = new Set(paths);
    if (paths.length) {
      const untracked = new Set(changes.filter((c) => c.kind === 'untracked').map((c) => c.path));
      const pairs = new Set(changes.filter((c) => c.kind === 'changed' && c.status === 'D' && untracked.has(c.path) && selected.has(c.path)).map((c) => c.path));
      const confirmed = new Set(paired);
      for (const p of confirmed) if (!pairs.has(p)) throw new GitError(t('Review the selected changes: {0}', p), null, '');
      for (const p of pairs) if (!confirmed.has(p)) throw new GitError(t('Also select the deletion and the untracked file: {0}', p), null, '');
      for (const c of changes) {
        if (c.status === 'D' && selected.has(c.path) && (await this.worktreeStat(c.path))?.isDirectory()) replaced.push(c.path);
        for (const p of c.oldPath ? [c.path, c.oldPath] : [c.path]) {
          if (selected.has(p) ? c.kind !== 'untracked' && untracked.has(p) && !pairs.has(p) : parentFolders(p).some((dir) => selected.has(dir))) {
            throw new GitError(t('Cannot shelve these changes separately. Move the other file first: {0}', p), null, '');
          }
        }
      }
    }
    const { gone, pathspecs } = await this.checkShelveIndex(selected);
    const restoredFiles = new Map<string, Stats | undefined>();
    const save = async (commit: string) => {
      await this.createShelfRef(id, 'shelve', commit);
      saved = true;
    };
    const dropStashed = async () => {
      if (!stashed) return;
      try {
        await this.dropStash(stashed);
      } catch (e) {
        // 其他失敗只會多留一筆 stash，不影響擱置的結果
        if (e instanceof StashLostError) throw e;
      }
    };
    const push = async (env: Record<string, string>) => {
      const opts = { cwd: this.root, env: { ...env, ...LITERAL } };
      // stash 找不到工作區和索引都沒有的路徑。只在索引副本放回這些刪除，失敗時保留原索引。
      const indexTree = gone.length ? (await runGit(this.gitPath, ['write-tree'], opts)).trim() : undefined;
      for (let i = 0; i < gone.length; i += 200) await runGit(this.gitPath, ['reset', '-q', '--', ...gone.slice(i, i + 200)], opts);
      let failure: unknown;
      try {
        await runGit(this.gitPath, ['stash', 'push', '--include-untracked', '-m', message, '--pathspec-from-file=-', '--pathspec-file-nul'], {
          ...opts, input: pathspecs.join('\0'),
        });
      } catch (e) {
        failure = e;
      }
      try {
        for (const p of gone) restoredFiles.set(p, await this.worktreeStat(p));
        stashed = await this.findShelfStash(id);
      } catch (e) {
        // 即使 push 報錯也可能已寫入清單。重試時以 id 辨識，其他程序可能已新增 stash。
        stashed = await this.findShelfStash(id).catch(() => undefined);
        if (!stashed && failure) throw failure;
        if (!stashed) throw new ShelfKeptError(e, e, message);
        if (restoredFiles.size !== gone.length) restoreError = e;
        else lookupError = e;
      }
      full = stashed;
      // 只有暫存版本變更時，stash 移走全部檔案仍會報錯。只移走一部分時，apply 無法可靠還原。
      if (failure && (!stashed || await this.hasChangesIn(paths, env))) restoreError = failure;
      if (stashed) full = await this.rewriteShelfCommit(stashed, paths, 'only', indexTree, paired, replaced);
      if (restoreError || lookupError) throw failure ?? restoreError ?? lookupError;
      return !!full;
    };
    const undoPush = async (env?: Record<string, string>) => {
      if (!full || restoreError) return;
      try {
        for (const [p, before] of restoredFiles) {
          const now = await this.worktreeStat(p);
          if (now && (!before || now.ino !== before.ino || now.ctimeMs !== before.ctimeMs || now.mtimeMs !== before.mtimeMs || now.size !== before.size)) {
            throw new GitError(t('File changed during shelve: {0}', p), null, '');
          }
        }
        // 原索引仍記錄刪除時，apply 會留下未追蹤檔。此時只需用 stash 寫過的副本還原工作區。
        if (env) await runGit(this.gitPath, ['stash', 'apply', full], { cwd: this.root, env });
        else await this.restoreShelved(full);
        for (const p of gone) {
          if (await this.worktreeStat(p)) throw new GitError(t('Could not restore the deletion of {0}', p), null, '');
        }
        full = undefined;
      } catch (err) {
        restoreError = err;
      }
    };
    try {
      if (paths.length && intent.length) {
        // stash 會檢查整個索引。只在它的副本排除 add -N，成功後在原索引副本重設選取的路徑。
        await this.withTempIndex((stashEnv) => this.updateIndex(async (env) => {
          await this.copyIndex(stashEnv.GIT_INDEX_FILE);
          await runGit(this.gitPath, ['update-index', '--force-remove', '-z', '--stdin'], {
            cwd: this.root, env: stashEnv, input: intent.join('\0') + '\0',
          });
          if (!await push(stashEnv)) return false;
          await runGit(this.gitPath, ['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], {
            cwd: this.root, env: { ...env, ...LITERAL }, input: pathspecs.join('\0'),
          });
          return true;
        }, () => undoPush(stashEnv)));
      } else if (gone.length) await this.updateIndex(push, undoPush);
      else if (paths.length) await push({});
      hash = partials.length > 0 ? await this.addPatchesToShelfCommit(full, partials, message) : full;
      if (hash) await save(hash);
      await dropStashed();
      if (!hash) return undefined;
      // keepChanges：部分段落的檔案本來就沒動，只有整個檔案的部分要套回去
      if (keepChanges) {
        if (full) await this.restoreShelved(full);
      } else if (partials.length) {
        const restore = await this.removePartials(partials);
        if (progress) progress.restore = () => this.exclusive(async () => {
          await restore();
          if (full) await this.restoreShelved(full);
        });
      }
      return hash;
    } catch (e) {
      if (e instanceof ShelfKeptError) throw e;
      await undoPush();
      if (full && restoreError) {
        if (lookupError && !saved) throw new ShelfKeptError(e, restoreError, message);
        if (!saved) {
          try {
            await save(hash ?? full);
          } catch {
            throw new ShelfKeptError(e, restoreError, message);
          }
        }
        await dropStashed();
        throw new ShelfKeptError(e, restoreError);
      }
      if (saved) await this.tryRun(['update-ref', '-d', SHELF_REF + id]);
      await dropStashed();
      throw e;
    }
  }

  private async checkShelveIndex(selected: ReadonlySet<string>): Promise<{ gone: string[]; pathspecs: string[] }> {
    const paths = [...selected];
    if (!paths.length || !(await this.headHash())) return { gone: [], pathspecs: paths };
    const roots = [...new Set(paths.map((p) => p.split('/')[0]))];
    const [head, index] = await Promise.all([this.treeEntries('HEAD', paths), this.indexEntries(roots)]);
    const folders = new Set([...index.keys()].flatMap(parentFolders));
    const gone: string[] = [];
    const pathspecs: string[] = [];
    for (const p of paths) {
      const parent = parentFolders(p).find((dir) => index.has(dir));
      if (parent) {
        if (!selected.has(parent)) throw new GitError(t('Cannot shelve these changes separately. Also select the staged file: {0}', parent), null, '');
        // 上層的 pathspec 已包含子路徑，另列已刪除的子檔會讓 stash 在寫入清單後失敗。
        continue;
      }
      pathspecs.push(p);
      // reset 上層檔案會清掉索引中的子檔案。只要有子檔案，stash 就能辨識這個路徑。
      if (!index.has(p) && !folders.has(p) && head.has(p) && !(await this.worktreeStat(p))) gone.push(p);
    }
    return { gone, pathspecs };
  }

  private async findShelfStash(id: string): Promise<string | undefined> {
    return (await this.readStashes()).find((s) => SHELF_MARK.exec(s.message)?.[1] === id)?.hash;
  }

  async hasChangesIn(paths: readonly string[], env: Record<string, string> = { GIT_OPTIONAL_LOCKS: '0' }): Promise<boolean> {
    for (let i = 0; i < paths.length; i += 200) {
      const out = await runGit(this.gitPath, ['status', '--porcelain', '--untracked-files=all', '--', ...paths.slice(i, i + 200)], { cwd: this.root, env: { ...env, ...LITERAL } });
      if (out.trim() !== '') return true;
    }
    return false;
  }

  /** 建立擱置的 ref；已存在時失敗，不覆寫另一筆擱置 */
  private async createShelfRef(id: string, reason: string, commit: string): Promise<void> {
    await this.run(['update-ref', '-m', reason, SHELF_REF + id, commit, '']);
  }

  /** 撤銷剛完成的擱置：把整筆變更放回工作區 */
  async restoreShelf(hash: string): Promise<void> {
    if (!isHash(hash)) throw new GitError(t('Invalid shelf: {0}', hash), null, '');
    await this.exclusive(() => this.restoreShelved(hash));
  }

  /**
   * 把擱置的整個檔案部分連同暫存的版本放回工作區；有任何一部分放不回去時丟出錯誤。
   * 不用 git stash apply --index：暫存區另有其他檔案時它會失敗，並清掉整個暫存區。
   */
  private async restoreShelved(commit: string): Promise<void> {
    await this.applyShelf(commit);
    const staged = (await this.run(['diff', '--ignore-submodules=none', '--name-only', '--no-renames', '-z', `${commit}^1`, `${commit}^2`])).split('\0').filter(Boolean);
    const lost = await this.restoreStagedNow(commit, staged, true);
    if (lost.length > 0) throw new GitError(t('Could not restore the staged version of {0}', lost.join(', ')), null, '');
  }

  /**
   * 取回後，把這些檔案擱置時暫存的版本放回暫存區。只處理暫存區與 HEAD 相同的檔案，不覆寫使用者另外暫存的內容。
   * 回傳放不回去、而且工作區也沒有同樣內容的檔案：從擱置移除就會遺失。
   */
  async restoreStaged(shelf: Pick<ShelfInfo, 'hash'>, paths: readonly string[]): Promise<string[]> {
    if (!isHash(shelf.hash)) throw new GitError(t('Invalid shelf: {0}', shelf.hash), null, '');
    for (const p of paths) assertRelPath(p);
    return this.exclusive(() => this.restoreStagedNow(shelf.hash, paths, false));
  }

  /** applied：剛以 git stash apply 套用（新增的檔案會被它暫存成工作區的版本，視同還沒暫存） */
  private async restoreStagedNow(commit: string, paths: readonly string[], applied: boolean): Promise<string[]> {
    const [base, staged, working, head, index] = await Promise.all([
      this.treeEntries(`${commit}^1`, paths),
      this.treeEntries(`${commit}^2`, paths),
      this.treeEntries(commit, paths),
      this.treeEntries('HEAD', paths),
      this.indexEntries(paths),
    ]);
    const direct: string[] = [];
    const lost: string[] = [];
    const merge: string[] = [];
    for (const p of paths) {
      const want = staged.get(p);
      if (want === base.get(p) || want === index.get(p)) continue;
      const untouched = index.get(p) === head.get(p) || (applied && index.get(p) === working.get(p));
      if (!untouched) lost.push(p);
      else if (head.get(p) === base.get(p)) direct.push(p);
      else merge.push(p);
    }
    for (const p of await this.indexClashes(direct.filter((x) => staged.has(x)), new Set(direct.filter((x) => !staged.has(x))))) {
      direct.splice(direct.indexOf(p), 1);
      lost.push(p);
    }
    // 會覆寫暫存區的要緊接在讀取之後；apply 只疊加變更，放在後面
    if (direct.length > 0) {
      const zero = '0'.repeat(commit.length);
      const input = direct.map((p) => `${staged.get(p) ?? `0 ${zero}`}\t${p}\0`).join('');
      await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { cwd: this.root, input });
    }
    for (const p of merge) if (!(await this.stagePatch(commit, p))) lost.push(p);
    return lost.filter((p) => staged.get(p) !== working.get(p));
  }

  /** paths 中寫入暫存區會取代其他項目的：上層資料夾或這個路徑底下，暫存區已有不在 removed 的檔案（update-index --index-info 會直接取代） */
  private async indexClashes(paths: readonly string[], removed: ReadonlySet<string>): Promise<string[]> {
    if (paths.length === 0) return [];
    const entries = new Set((await this.indexEntries([...new Set(paths.map((p) => p.split('/')[0]))])).keys());
    for (const p of removed) entries.delete(p);
    return clashingPaths(paths, entries);
  }

  /** HEAD 已和擱置時不同：把暫存的變更合併進暫存區 */
  private stagePatch(commit: string, p: string): Promise<boolean> {
    return this.mergeIntoIndex(`${commit}^1`, `${commit}^2`, p);
  }

  /** 持有 Git 的 index.lock，避免比對和寫入之間蓋掉外部暫存的內容。 */
  private async updateIndex(
    build: (env: Record<string, string>) => Promise<boolean>,
    onFailure?: (env: Record<string, string>) => Promise<void>,
  ): Promise<void> {
    const index = path.join(this.gitDir, 'index');
    const lock = `${index}.lock`;
    const handle = await retryIndexFile(lock, () => fsp.open(lock, 'wx'), true);
    try {
      await handle.close();
      await this.withIndexCopy(async (env) => {
        try {
          if (!(await build(env))) return;
          await retryIndexFile(index, () => fsp.rename(env.GIT_INDEX_FILE, index));
        } catch (e) {
          await onFailure?.(env);
          throw e;
        }
      });
    } finally {
      await retryIndexFile(lock, () => fsp.unlink(lock));
    }
  }

  /** 逐段提交後只合併能對齊的行，無法合併時保留暫存區原值。 */
  private async rebaseStaged(entry: string, from?: string, to?: string): Promise<string | undefined> {
    const [mode, ours] = entry.split(' ');
    const blobs = [ours, from?.split(' ')[1], to?.split(' ')[1]];
    if (!mode.startsWith('100') || blobs.some((b) => !b)) return undefined;
    const dir = await fsp.mkdtemp(path.join(this.gitDir, 'branchloft-merge-'));
    try {
      const files = await Promise.all(
        blobs.map(async (b, i) => {
          const file = path.join(dir, String(i));
          await fsp.writeFile(file, await runGitBuffer(this.gitPath, ['cat-file', 'blob', b!], { cwd: this.root }));
          return file;
        }),
      );
      let merged: Buffer;
      try {
        merged = await runGitBuffer(this.gitPath, ['merge-file', '-p', '-q', ...files], { cwd: this.root });
      } catch (e) {
        if (!(e instanceof GitError) || !e.exitCode || e.exitCode < 1 || e.exitCode > 127) return undefined;
        // merge-file 把相鄰行視為同一衝突。以兩份 diff 的原始行號區分真正重疊的修改。
        const data = await Promise.all(files.map((file) => fsp.readFile(file)));
        if (data.some((b) => b.includes(0))) return undefined;
        const ranges = await Promise.all([0, 2].map(async (side) => {
          const diff = await this.run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--inter-hunk-context=0', '-U0', blobs[1]!, blobs[side]!]);
          return lineRanges(diff);
        }));
        if (ranges.some((list) => !list.length)) return undefined;
        const lines = (b: Buffer) => b.length ? b.toString('latin1').split(/(?<=\n)/) : [];
        const combined = combineStaged(lines(data[0]), lines(data[2]), ranges[0], ranges[1]);
        if (!combined) return undefined;
        merged = combined;
      }
      const blob = (await runGit(this.gitPath, ['hash-object', '-w', '--stdin'], { cwd: this.root, input: merged })).trim();
      return `${mode} ${blob}`;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /** 把 from 到 to 的變更以三方合併放進暫存區；有衝突或合併期間又被暫存時回傳 false，暫存區不變 */
  private async mergeIntoIndex(from: string, to: string, p: string): Promise<boolean> {
    const patch = await this.diffPaths([from, to], [p]);
    return this.withIndexCopy(async (env) => {
      const before = (await this.indexEntries([p])).get(p);
      try {
        await runGit(this.gitPath, ['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], { cwd: this.root, input: patch, env });
      } catch {
        return false;
      }
      const merged = (await this.indexEntries([p], env)).get(p);
      if ((await this.indexEntries([p])).get(p) !== before) return false;
      const zero = '0'.repeat((merged ?? before ?? '').split(' ')[1]?.length ?? 40);
      await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { cwd: this.root, input: `${merged ?? `0 ${zero}`}\t${p}\0` });
      return true;
    });
  }

  private async copyIndex(tmpIndex: string): Promise<void> {
    const index = path.join(this.gitDir, 'index');
    if (!existsSync(index)) return;
    const { atime, mtimeMs } = await fsp.stat(index);
    await fsp.copyFile(index, tmpIndex);
    // git 以 index 的修改時間判斷要不要比對內容；複本較新時，同一秒內改過而大小相同的檔案會被當成沒改
    await fsp.utimes(tmpIndex, atime, Math.floor(mtimeMs / 1000));
  }

  private async withIndexCopy<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
    return this.withTempIndex(async (env) => {
      await this.copyIndex(env.GIT_INDEX_FILE);
      return fn(env);
    });
  }

  private async withTempIndex<T>(fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
    const tmpIndex = path.join(this.gitDir, `branchloft-apply-${randomUUID()}`);
    try {
      return await fn({ GIT_INDEX_FILE: tmpIndex });
    } finally {
      for (const f of [tmpIndex, `${tmpIndex}.lock`]) await fsp.rm(f, { force: true });
    }
  }

  private async configuredModulePaths(...source: string[]) {
    const config = await this.run(['config', '--null', ...source, '--list']);
    return new Set(config.split('\0').filter((r) => /^submodule\..*\.path\n/.test(r)).map((r) => r.slice(r.indexOf('\n') + 1)));
  }

  /** 只配對變更過的 path。單獨修改 url、branch 等設定仍可當一般檔案處理。 */
  private async modulePaths(before?: string, after?: string): Promise<string[]> {
    if (before === after) return [];
    const read = (entry?: string) => entry ? this.configuredModulePaths('--blob', entry.slice(7)) : new Set<string>();
    const [a, b] = await Promise.all([read(before), read(after)]);
    return [...a, ...b].filter((p) => a.has(p) !== b.has(p));
  }

  /** gitlink 直接比對樹與索引，不受 ignore 設定影響。選到 .gitmodules 時須檢查整個 repo。 */
  private async shelfSubmodules(paths: string[], shelf?: Pick<ShelfInfo, 'hash' | 'parents'>) {
    const config = '.gitmodules';
    const checkAll = paths.includes(config);
    const roots = checkAll ? ['.'] : [...new Set(paths.map((p) => p.split('/')[0]))];
    const modules = new Set<string>();
    const structural = new Set<string>();
    const embedded = new Set<string>();
    const links = async (ref?: string) => {
      const found = new Set<string>();
      const args = ref ? ['ls-tree', '-r', '-z', ref] : ['ls-files', '-t', '-s', '-o', '--exclude-standard', '-z'];
      for (let i = 0; i < roots.length; i += 200) {
        const out = await runGit(this.gitPath, [...args, '--', ...roots.slice(i, i + 200)], { cwd: this.root, env: LITERAL });
        for (const rec of out.split('\0')) {
          // -t 區分未追蹤檔名與索引記錄。未追蹤的巢狀 repo 以 / 結尾。
          if (!ref && rec.startsWith('? ')) {
            if (rec.endsWith('/')) embedded.add(rec.slice(2, -1));
          } else if (rec.startsWith('160000 ', ref ? 0 : 2)) found.add(rec.slice(rec.indexOf('\t') + 1));
        }
      }
      return found;
    };
    const compare = (...trees: Set<string>[]) => {
      for (const tree of trees) for (const p of tree) {
        modules.add(p);
        if (trees.some((other) => !other.has(p))) structural.add(p);
      }
    };
    const head = await this.headHash();
    const [tracked, index] = await Promise.all([head ? links(head) : new Set<string>(), links()]);
    compare(tracked, index);
    if (index.size) {
      const changed = await this.run(['diff-files', '--ignore-submodules=dirty', '--no-renames', '--diff-filter=DT', '--name-only', '-z', '--']);
      for (const p of changed.split('\0')) if (index.has(p)) structural.add(p);
    }
    for (const p of index) {
      if (structural.has(p) || !(await this.worktreeStat(p))?.isDirectory()) continue;
      // Git 不區分未初始化的空目錄和取代子模組的一般目錄。
      if (!(await this.worktreeStat(p + '/.git')) && (await fsp.readdir(path.join(this.root, p))).length) structural.add(p);
    }
    if (shelf) {
      compare(...await Promise.all([shelf.parents[0], shelf.parents[1], shelf.hash].map(links)));
      if (shelf.parents[2]) for (const p of await links(shelf.parents[2])) structural.add(p);
      // 被忽略的巢狀 repo 不在 ls-files -o 清單中。只檢查待取回路徑的上層，避免掃描所有忽略檔。
      for (const dir of new Set(paths.flatMap(parentFolders))) {
        if (embedded.has(dir) || modules.has(dir)) continue;
        if (await this.worktreeStat(dir + '/.git') && !(await this.indexEntries([dir])).size) embedded.add(dir);
      }
    }
    if (embedded.size || checkAll) {
      // 新增後取消暫存的子模組也會列為未追蹤。任一份設定仍登記該路徑就須保護。
      const [entries, file] = await Promise.all([this.indexEntries([config]), this.worktreeStat(config)]);
      const [staged, work] = await Promise.all([
        entries.has(config) ? this.configuredModulePaths('--blob', ':' + config) : [],
        file?.isFile() ? this.configuredModulePaths('--file', config) : [],
      ]);
      for (const p of new Set([...staged, ...work])) {
        if (embedded.has(p)) structural.add(p);
        else if (checkAll && !modules.has(p) && p) {
          // 目錄被忽略時，清單上只剩 .gitmodules。
          assertRelPath(p);
          if (await this.worktreeStat(p + '/.git')) structural.add(p);
        }
      }
    }
    for (const p of structural) modules.add(p);
    const nested = new Set(clashingPaths(paths, modules));
    const blocked = paths.filter((p) => nested.has(p) || (shelf ? modules : structural).has(p) || (p === config && structural.size));
    const skipped = new Map<string, string>();
    const overlap = new Set(clashingPaths(paths, embedded));
    for (const p of paths) {
      if (embedded.has(p) || overlap.has(p)) skipped.set(p, t('Skipped {0} to leave the nested repository unchanged.', p));
      else if (!shelf && modules.has(p)) skipped.set(p, t('Skipped {0}. The Shelf does not support submodules.', p));
    }
    if (shelf) for (const p of blocked) skipped.set(p, t('Cannot unshelve {0}. The Shelf does not support submodules.', p));
    return { blocked, skipped };
  }

  /** treeish 中這些路徑（含資料夾底下）的項目：路徑 → 「mode blob」 */
  private async treeEntries(treeish: string, paths: readonly string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (let i = 0; i < paths.length; i += 200) {
      const out = await runGit(this.gitPath, ['ls-tree', '-r', '-z', treeish, '--', ...paths.slice(i, i + 200)], { cwd: this.root, env: LITERAL });
      for (const rec of out.split('\0').filter(Boolean)) {
        const tab = rec.indexOf('\t');
        const [mode, , blob] = rec.slice(0, tab).split(' ');
        map.set(rec.slice(tab + 1), `${mode} ${blob}`);
      }
    }
    return map;
  }

  /** 暫存區中這些路徑的項目：路徑 → 「mode blob」；未合併的為「unmerged」 */
  private async indexEntries(paths: readonly string[], env?: Record<string, string>): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    for (let i = 0; i < paths.length; i += 200) {
      const out = await runGit(this.gitPath, ['ls-files', '-s', '-z', '--', ...paths.slice(i, i + 200)], { cwd: this.root, env: { ...env, ...LITERAL } });
      for (const rec of out.split('\0').filter(Boolean)) {
        const tab = rec.indexOf('\t');
        const [mode, blob, stage] = rec.slice(0, tab).split(' ');
        map.set(rec.slice(tab + 1), stage === '0' ? `${mode} ${blob}` : 'unmerged');
      }
    }
    return map;
  }

  private async currentHunks(p: { path: string; patch: Buffer }) {
    const selected = parseFileDiff(p.patch.toString('latin1'));
    const current = parseFileDiff((await this.rawFileDiff(p.path)).toString('latin1'));
    const found = findHunks(current, new Set(hunkIds(selected)));
    const index = current.header.map((line) => /^index ([a-f0-9]+)\.\.([a-f0-9]+)/.exec(line)).find(Boolean);
    if (!index || !found.chosen.length || found.missing || !selected.header.some((line) => line.startsWith(`index ${index[1]}..`))) {
      throw new GitError(t('File changed during shelve: {0}', p.path), null, '');
    }
    const oldMode = current.header.find((line) => line.startsWith('old mode '))?.slice(9);
    return { oldMode, base: index[1], work: index[2], ranges: lineRanges(found.chosen.map((h) => h.header).join('\n')) };
  }

  /** git apply -R 會搜尋其他相符位置。只依最新 diff 兩側的行號替換，保留原始位元組與檔尾。 */
  private async withoutHunks(p: { path: string }, data: Buffer, diff: { base: string; work: string; ranges: LineHunk[] }): Promise<Buffer> {
    const { base, work, ranges } = diff;
    const cwd = this.root;
    const file = `--path=${p.path}`;
    const hash = async (input: Buffer, ...args: string[]) => (await runGit(this.gitPath, ['hash-object', ...args, '--stdin'], { cwd, input })).trim();
    const read = (id: string, ...args: string[]) => runGitBuffer(this.gitPath, ['cat-file', ...args, id], { cwd });
    const replace = (original: Buffer, current: Buffer) => {
      const before = original.toString('latin1').split(/(?<=\n)/);
      const now = current.toString('latin1').split(/(?<=\n)/);
      const parts: string[] = [];
      let cursor = 0;
      for (const h of ranges) {
        parts.push(now.slice(cursor, h.b0).join(''), before.slice(h.a0, h.a1).join(''));
        cursor = h.b1;
      }
      parts.push(now.slice(cursor).join(''));
      return Buffer.from(parts.join(''), 'latin1');
    };
    const [actual, raw, original] = await Promise.all([hash(data, file), hash(data), read(base, 'blob')]);
    if (actual !== work) throw new GitError(t('File changed during shelve: {0}', p.path), null, '');
    if (raw === work) return replace(original, data);
    // diff 依 Git 轉換後的內容計行。先保留段落外的原始換行，若編碼或 filter 改變行界，改由 Git 轉回整份檔案。
    if (await hash(data, '-w', file) !== work) throw new GitError(t('File changed during shelve: {0}', p.path), null, '');
    const clean = await read(work, 'blob');
    const expected = await hash(replace(original, clean), '-w');
    if (clean.equals(Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))) {
      const result = replace(await read(base, '--filters', file), data);
      if (await hash(result, file) === expected) return result;
    }
    const converted = await read(expected, '--filters', file);
    if (await hash(converted, file) !== expected) throw new GitError(t('File changed during shelve: {0}', p.path), null, '');
    return converted;
  }

  /** 除了已被外部修改的檔案，失敗時恢復原樣。無法恢復則保留擱置。 */
  private async removePartials(partials: { path: string; patch: Buffer }[]): Promise<() => Promise<void>> {
    const done: { path: string; file: string; data: Buffer; after: Buffer; mode: number; afterMode: number }[] = [];
    const restore = async () => {
      const results = await Promise.allSettled(done.map(async (d) => {
        await this.checkParents([d.path]);
        const stat = await this.worktreeStat(d.path);
        if (!stat?.isFile() || stat.mode !== d.afterMode || !(await fsp.readFile(d.file)).equals(d.after)) {
          throw new GitError(t('Changed in the meantime: {0}', d.path), null, '');
        }
        await fsp.writeFile(d.file, d.data);
        if (d.mode !== d.afterMode) await fsp.chmod(d.file, d.mode & 0o777);
      }));
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    };
    try {
      for (const p of partials) {
        await this.checkParents([p.path]);
        const file = path.join(this.root, p.path);
        const changed = () => new GitError(t('File changed during shelve: {0}', p.path), null, '');
        const stat = await this.worktreeStat(p.path);
        if (!stat?.isFile()) throw changed();
        const data = await fsp.readFile(file);
        const diff = await this.currentHunks(p);
        const after = await this.withoutHunks(p, data, diff);
        // Git 只記錄可執行與否。還原執行位元時不擴大原有的讀寫權限。
        let afterMode = stat.mode;
        if (process.platform !== 'win32') {
          if (diff.oldMode === '100644') afterMode &= ~0o111;
          if (diff.oldMode === '100755') afterMode |= 0o100 | ((stat.mode & 0o444) >> 2);
        }
        const tmp = path.join(path.dirname(file), `.branchloft-${randomUUID()}`);
        const handle = await fsp.open(tmp, 'wx', afterMode);
        try {
          try {
            await handle.writeFile(after);
            if (process.platform !== 'win32') await handle.chmod(afterMode & 0o777);
          } finally {
            await handle.close();
          }
          await withLockRetry(async () => {
            const current = await this.worktreeStat(p.path);
            if (current?.ino !== stat.ino || current.mode !== stat.mode || !(await fsp.readFile(file)).equals(data)) throw changed();
            await fsp.rename(tmp, file);
          }, (e) => isIndexFileBusy((e as NodeJS.ErrnoException)?.code));
        } catch (e) {
          await fsp.rm(tmp, { force: true });
          throw e;
        }
        done.push({ path: p.path, file, data, after, mode: stat.mode, afterMode });
        if ((await this.worktreeStat(p.path))?.mode !== afterMode || !(await fsp.readFile(file)).equals(after)) throw changed();
      }
      return restore;
    } catch (e) {
      try { await restore(); } catch (err) { throw new ShelfKeptError(e, err); }
      throw e;
    }
  }

  /**
   * 把部分段落的 patch 加進擱置的內容：以 full（整個檔案部分的擱置 commit）為基礎；沒有時從 HEAD 建立 stash 結構。
   * 套用後沒有任何變更時回傳 full。
   */
  private async addPatchesToShelfCommit(full: string | undefined, partials: { path: string; patch: Buffer }[], message: string): Promise<string | undefined> {
    const head = await this.headHash();
    if (!head) throw new GitError(t('Cannot shelve part of a file before the first commit'), null, '');
    const tmpIndex = path.join(this.gitDir, `branchloft-shelf-patch-${process.pid}-${Date.now()}`);
    const git = (args: string[], input?: Buffer) => runGit(this.gitPath, args, { cwd: this.root, env: { GIT_INDEX_FILE: tmpIndex }, input });
    try {
      let base = head;
      let parents: string[];
      let subject: string;
      let env: Record<string, string> = {};
      if (full) {
        const [parentList, s, authorDate, committerDate] = (await this.run(['log', '-1', '--format=%P%x1f%s%x1f%aI%x1f%cI', full])).trim().split('\x1f');
        parents = parentList.split(' ');
        base = parents[0];
        subject = s;
        env = { GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: committerDate };
        await git(['read-tree', full]);
      } else {
        // 與 git stash 相同的結構：index commit（與 HEAD 相同）＋工作區 commit
        const branch = await this.currentBranch();
        const headSubject = (await this.run(['log', '-1', '--format=%h %s', head])).trim();
        const headTree = (await this.run(['rev-parse', `${head}^{tree}`])).trim();
        const index = (await runGit(this.gitPath, ['commit-tree', headTree, '-p', head, '-m', `index on ${branch}: ${headSubject}`], { cwd: this.root })).trim();
        parents = [head, index];
        subject = `On ${branch}: ${message}`;
        await git(['read-tree', head]);
      }
      for (const p of partials) await git(['apply', '--cached', '--whitespace=nowarn', '-'], anchorPatch(p.patch, 'old'));
      const tree = (await git(['write-tree'])).trim();
      const baseTree = (await this.run(['rev-parse', `${base}^{tree}`])).trim();
      if (!full && tree === baseTree) return undefined;
      return (await runGit(this.gitPath, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', shelfMessage(subject, this.worktree)], { cwd: this.root, env })).trim();
    } finally {
      for (const f of [tmpIndex, `${tmpIndex}.lock`]) if (existsSync(f)) await fsp.rm(f, { force: true });
    }
  }

  /** 目前的 branch；detached 時為 git stash 訊息使用的「(no branch)」 */
  async currentBranch(): Promise<string> {
    return (await this.tryRun(['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim() || '(no branch)';
  }

  async listShelves(): Promise<ShelfInfo[]> {
    const out = (await this.exclusive(() => this.tryRun(['for-each-ref', '--format=%(refname)%1f%(objectname)%1f%(parent)%1f%(committerdate:unix)%1f%(subject)%1f%(contents:body)%1e', SHELF_REF]))) ?? '';
    return out
      .split('\x1e')
      .map((r) => r.replace(/^\n/, ''))
      .filter(Boolean)
      .map((r) => {
        const [ref, hash, parents, ct, subject = '', body = ''] = r.split('\x1f');
        const id = ref.slice(SHELF_REF.length);
        return { id, name: SHELF_MARK.exec(subject)?.[2] ?? '', branch: /^On ([^:]+):/.exec(subject)?.[1], worktree: shelfWorktree(body), hash, parents: parents ? parents.split(' ') : [], time: Number(ct) };
      })
      .sort((a, b) => b.time - a.time);
  }

  /** 只有本次 patch 會刪除的檔案才能讓位給同名的未追蹤檔。忽略的檔案也要保護。 */
  private async canReplaceFolder(folder: string, deletions: ReadonlySet<string>, folders: ReadonlySet<string>): Promise<boolean> {
    if (!folders.has(folder)) return false;
    const entries = await fsp.readdir(path.join(this.root, folder), { withFileTypes: true });
    if (!entries.length) return false;
    for (const entry of entries) {
      const p = folder + '/' + entry.name;
      if (entry.isDirectory()) {
        if (!(await this.canReplaceFolder(p, deletions, folders))) return false;
      } else if (!deletions.has(p)) return false;
    }
    return true;
  }

  async getUnshelveFiles(shelf: Pick<ShelfInfo, 'hash' | 'parents'>, checkExists = true): Promise<(StashFile & { exists?: boolean })[]> {
    const files = await this.getShelfFiles(shelf);
    const { skipped } = await this.shelfSubmodules(files.flatMap(shelfPaths), shelf);
    const folders = new Set([...shelfDeletions(files)].flatMap(parentFolders));
    return Promise.all(files.map(async (f) => {
      const manual = shelfPaths(f).map((p) => skipped.get(p)).find(Boolean);
      if (manual) return { ...f, manual };
      if (!checkExists || !f.untracked) return f;
      assertRelPath(f.path);
      const stat = await this.worktreeStat(f.path);
      // 同一筆擱置會刪除子檔時，預選兩項。送出後再依實際選取檢查整個目錄。
      if (!stat || (stat.isDirectory() && folders.has(f.path))) return f;
      return { ...f, exists: true };
    }));
  }

  /** 取回擱置發生衝突時記下擱置名稱，讓衝突畫面標示「對方」是哪一筆擱置 */
  private get unshelveMarker(): string {
    return path.join(this.gitDir, 'branchloft-unshelve');
  }

  private async clearUnshelveMarker(): Promise<void> {
    await fsp.rm(this.unshelveMarker, { force: true });
  }

  /**
   * 取回 shelf 的變更到工作區。未指定 paths 時整筆套用，有 add -N 時逐檔套用。
   * 指定時只取回這些檔案：已追蹤的以 patch 套用（套不上時改用三方合併，衝突標記留在檔案中、仍會還原未追蹤檔案再丟出 ApplyConflictError），
   * 未追蹤的直接還原（已存在時中止，列在 overwrite 的才覆蓋）。label 為衝突畫面上「對方」的名稱。
   */
  async unshelve(shelf: Pick<ShelfInfo, 'hash' | 'parents'>, paths?: string[], opts: UnshelveOptions = {}): Promise<string[]> {
    if (!isHash(shelf.hash)) throw new GitError(t('Invalid shelf: {0}', shelf.hash), null, '');
    return this.exclusive(async () => {
      const skipped: string[] = [];
      // 跨 repo 取回已在建立進度清單前排除子模組。
      if (!opts.progress) {
        const files = await this.getUnshelveFiles(shelf, false);
        if (files.some((f) => f.manual)) {
          const plan = unshelveSelection(files, paths ?? files.flatMap(shelfPaths), opts.untracked);
          skipped.push(...plan.skipped);
          if (!plan.paths.length && !plan.untracked.length) return skipped;
          paths = plan.paths;
          opts = { ...opts, untracked: plan.untracked };
        }
      }
      if (!opts.progress?.conflict) await this.clearUnshelveMarker();
      if (paths) await this.unshelveNow(shelf, paths, opts);
      else await this.applyShelf(shelf.hash);
      return skipped;
    });
  }

  /** 已取回路徑的實際內容。刪除後由子檔案建立的目錄也代表原檔不存在。 */
  private async unshelvedVersion(p: string): Promise<string> {
    for (const parent of parentFolders(p)) {
      const stat = await this.worktreeStat(parent);
      if (stat?.isSymbolicLink()) throw new GitError(t('Move the file blocking this folder first: {0}', parent), null, '');
      if (!stat?.isDirectory()) return 'absent';
    }
    const stat = await this.worktreeStat(p);
    if (!stat || stat.isDirectory()) return 'absent';
    const file = path.join(this.root, p);
    if (stat.isSymbolicLink()) return `link:${await fsp.readlink(file)}`;
    if (!stat.isFile()) throw new GitError(t('Not a regular file: {0}', p), null, '');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return `${stat.mode}:${hash.digest('hex')}`;
  }

  /** 重試只能略過仍在工作區的版本。讀取失敗時保留擱置。 */
  async changedSinceUnshelve(progress: UnshelveProgress, paths: readonly string[], untracked: readonly string[]): Promise<string[]> {
    const changed: string[] = [];
    for (const [files, versions] of [[paths, progress.applied], [untracked, progress.added]] as const) {
      for (const p of files) {
        const version = versions.get(p);
        if (version !== undefined && await this.unshelvedVersion(p) !== version) changed.push(p);
      }
    }
    return changed;
  }

  /** 只認這筆取回新增的衝突，不能把原本就有的衝突算進來。 */
  async remainingUnshelveConflict(previous: ApplyConflictError): Promise<ApplyConflictError | undefined> {
    const current = new Set(await this.unmergedPaths());
    const remaining = previous.paths.filter((p) => current.has(p));
    if (remaining.length) return new ApplyConflictError(previous.reason, remaining);
    if (!current.size) await this.clearUnshelveMarker();
    return undefined;
  }

  private async applyShelf(hash: string): Promise<void> {
    await this.waitForIndex();
    const intent = await this.intentToAdd();
    if (!intent.length) {
      await this.run(['stash', 'apply', hash]);
      return;
    }
    // stash apply 會檢查未選的 add -N。逐檔取回也能將衝突的三方版本寫回真正的索引。
    const parents = (await this.run(['show', '-s', '--format=%P', hash])).trim().split(' ');
    const files = await this.getStashFiles({ hash, parents });
    const paths = files.filter((f) => !f.untracked).flatMap((f) => f.oldPath ? [f.oldPath, f.path] : [f.path]);
    const untracked = files.filter((f) => f.untracked).map((f) => f.path);
    this.checkIntent(intent, [...paths, ...untracked]);
    await this.unshelveNow({ hash, parents }, paths, { untracked });
  }

  private async unshelveNow(shelf: Pick<ShelfInfo, 'hash' | 'parents'>, paths: string[], opts: UnshelveOptions): Promise<void> {
    const progress: UnshelveProgress = opts.progress ?? { applied: new Map(), added: new Map() };
    const remember = async (files: string[], versions = progress.applied) => {
      if (!opts.progress) return;
      for (const p of files) {
        const version = await this.unshelvedVersion(p);
        versions.set(p, version);
        if (versions === progress.added && paths.includes(p)) progress.applied.set(p, version);
      }
    };
    for (const p of paths) assertRelPath(p);
    const untrackedCommit = shelf.parents[2] && isHash(shelf.parents[2]) ? shelf.parents[2] : undefined;
    const untrackedAll = untrackedCommit ? (await this.run(['ls-tree', '-r', '-z', '--name-only', untrackedCommit])).split('\0').filter(Boolean) : [];
    const want = new Set(paths);
    const added = opts.untracked ?? untrackedAll.filter((p) => want.has(p));
    const untracked = added.filter((p) => !progress.added.has(p));
    const tracked = paths.filter((p) => !progress.applied.has(p) && (opts.untracked || !added.includes(p)));
    const exists: string[] = [];
    const deletions = shelfDeletions(await this.getShelfFiles(shelf), new Set(tracked));
    const folders = new Set([...deletions].flatMap(parentFolders));
    for (const p of untracked) {
      assertRelPath(p);
      if (!untrackedAll.includes(p) || (tracked.includes(p) && !deletions.has(p))) throw new GitError(t('Select one version of {0} at a time.', p), null, '');
      const parents = parentFolders(p);
      const replaced = parents.find((q) => deletions.has(q));
      await this.checkParents([replaced ?? p]);
      if (replaced) {
        const parent = await this.worktreeStat(replaced);
        if (parent?.isFile()) continue;
        await this.checkParents([p]);
      }
      const stat = await this.worktreeStat(p);
      if (deletions.has(p)) {
        // 舊擱置把刪除與同名新檔分開保存。只允許 patch 移除原檔，不能授權覆蓋後來的檔案。
        const base = shelf.hash + '^1';
        const index = await this.indexEntries([p]);
        const diff = await runGit(this.gitPath, ['diff', '--ignore-submodules=dirty', '--no-ext-diff', '--name-only', '-z', base, '--', p], { cwd: this.root, env: LITERAL });
        if (!stat || diff || index.get(p) !== (await this.treeEntries(base, [p])).get(p)) exists.push(p);
        continue;
      }
      if (stat?.isDirectory() && await this.canReplaceFolder(p, deletions, folders)) continue;
      if (stat && (!opts.overwrite?.includes(p) || stat.isDirectory())) exists.push(p);
    }
    if (exists.length > 0) throw new GitError(t('Already exists, not restored: {0}', exists.join(', ')), null, '');
    // 已追蹤的先套用：失敗（沒有衝突）時整批都沒套用，未追蹤的也不還原，工作區維持原樣
    if (tracked.length > 0) {
      const patch = await this.unshelvePatch(shelf.hash, tracked, progress.applied);
      if (patch.length > 0) {
        try {
          await this.applyToWorktree(patch, tracked);
        } catch (e) {
          if (!(e instanceof ApplyConflictError)) throw e;
          progress.conflict = new ApplyConflictError(e.reason, [...new Set([...(progress.conflict?.paths ?? []), ...e.paths])]);
        }
      }
      await remember(tracked);
      if (progress.conflict && opts.label) await fsp.writeFile(this.unshelveMarker, opts.label, 'utf8');
    }
    await this.checkParents(untracked);
    for (let i = 0; i < untracked.length; i += 200) {
      const batch = untracked.slice(i, i + 200);
      for (const p of batch) {
        const stat = await this.worktreeStat(p);
        if (stat && (deletions.has(p) || !opts.overwrite?.includes(p) || stat.isDirectory())) throw new GitError(t('Already exists, not restored: {0}', p), null, '');
      }
      await runGit(this.gitPath, ['restore', `--source=${untrackedCommit}`, '--worktree', '--', ...batch], { cwd: this.root, env: LITERAL });
      await remember(batch, progress.added);
    }
    if (progress.conflict) throw progress.conflict;
  }

  /**
   * 在工作區反向套用這些檔案的變更（不建立 commit）。left／right 是變更前後的 revision，'' 表示該側不存在。
   * 衝突以標記留在檔案中，並丟出錯誤；其他失敗時工作區維持原樣。
   */
  async revertFiles(changes: { left: string; right: string; paths: string[] }[]): Promise<{ count: number; skipped: string[] }> {
    for (const c of changes) {
      for (const p of c.paths) assertRelPath(p);
      for (const rev of [c.left, c.right]) if (rev !== '' && !isHash(rev)) throw new GitError(t('Invalid revision: {0}', rev), null, '');
    }
    const empty = (await runGit(this.gitPath, ['hash-object', '-t', 'tree', '--stdin'], { cwd: this.root, input: '' })).trim();
    const patches: Buffer[] = [];
    const skipped: string[] = [];
    const paths: string[] = [];
    let count = 0;
    for (const c of changes) {
      const left = c.left || empty;
      const right = c.right || empty;
      const [to, from] = await Promise.all([this.treeEntries(left, c.paths), this.treeEntries(right, c.paths)]);
      const paired = await this.modulePaths(from.get('.gitmodules'), to.get('.gitmodules'));
      const ordinary = c.paths.filter((p) => {
        const target = to.get(p);
        if (p === '.gitmodules' && paired.length) {
          skipped.push(t('Left .gitmodules unchanged. Revert the submodule paths manually: {0}', paired.join(', ')));
        } else if (target?.startsWith('160000 ')) {
          skipped.push(t('Skipped submodule {0}. Switch to {1} inside the submodule manually.', p, target.slice(7)));
        } else if (from.get(p)?.startsWith('160000 ')) {
          skipped.push(t('Skipped submodule {0}. The target has no submodule at this path. Handle it manually.', p));
        } else return true;
        return false;
      });
      if (!ordinary.length) continue;
      const part = await this.diffPaths([left, right], ordinary);
      if (!part.length) continue;
      patches.push(part);
      paths.push(...ordinary);
      count++;
    }
    const patch = Buffer.concat(patches);
    if (patch.length) await this.applyToWorktree(patch, paths, ['--reverse']);
    return { count, skipped };
  }

  /**
   * 從 shelf 移除這些檔案（取回後），其餘保留：重建 stash 結構的 commit，不動工作區與真正的 index。
   * 全部移除後沒有任何變更時刪除整筆，回傳 'dropped'。paths 中 rename 要包含新舊路徑。
   */
  async removeFromShelf(id: string, paths: string[], untracked = paths, expected?: string, onRewrite?: (hash: string) => void): Promise<'kept' | 'dropped'> {
    assertShelfId(id);
    for (const p of paths) assertRelPath(p);
    return this.exclusive(async () => {
      const ref = SHELF_REF + id;
      const hash = (await this.run(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
      if (expected && hash !== expected) throw new GitError(t('The shelf changed. Reload it before removing files.'), null, '');
      for (const p of untracked) assertRelPath(p);
      const rewritten = await this.rewriteShelfCommit(hash, paths, 'remove', undefined, untracked);
      if (!rewritten) {
        await this.run(['update-ref', '-d', ref, hash]);
        return 'dropped';
      }
      await this.run(['update-ref', '-m', 'unshelve files', ref, rewritten, hash]);
      onRewrite?.(rewritten);
      return 'kept';
    });
  }

  /**
   * 以暫時的 index 重建 stash 結構的 commit（工作區 tree、index commit、未追蹤檔案 commit），保留原本的訊息與時間：
   * - 'only'：只留下 paths 的變更（git stash push -- 路徑 會把整個暫存區記進去，擱置要排除沒選的檔案）
   * - 'remove'：移除 paths 的變更，其餘保留
   * stagedTree 是要記錄的暫存區，預設為 stash 中的那一份。
   * 結果沒有任何變更時回傳 undefined。
   */
  private async rewriteShelfCommit(hash: string, paths: string[], mode: 'only' | 'remove', stagedTree?: string, untracked: string[] = [], replaced: string[] = []): Promise<string | undefined> {
    const [parentList, subject, authorDate, committerDate, body] = (await this.run(['log', '-1', '--format=%P%x1f%s%x1f%aI%x1f%cI%x1f%b', hash])).trim().split('\x1f');
    const [base, indexCommit, untrackedCommit] = parentList.split(' ');
    const tmpIndex = path.join(this.gitDir, `branchloft-shelf-index-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: tmpIndex, ...LITERAL };
    const git = (args: string[], input?: string) => runGit(this.gitPath, args, { cwd: this.root, env, input });
    const dates = { GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: committerDate };
    const commitTree = async (tree: string, parents: string[], message: string) =>
      (await runGit(this.gitPath, ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message], { cwd: this.root, env: dates })).trim();
    /** 從 start 的 tree 開始，把 paths 換成 source 中的內容（source 沒有、或未指定 source 時移除）後寫出 tree */
    const patchTree = async (start: string, source: string | undefined, selected = paths): Promise<string> => {
      await git(['read-tree', start]);
      const want = source ? await this.treeEntries(source, selected) : new Map<string, string>();
      const remove = [...(await this.treeEntries(start, selected)).keys()].filter((p) => !want.has(p));
      if (want.size > 0) await git(['update-index', '-z', '--index-info'], [...want].map(([p, e]) => `${e}\t${p}\0`).join(''));
      for (let i = 0; i < remove.length; i += 200) await git(['update-index', '--force-remove', '--', ...remove.slice(i, i + 200)]);
      // stash -u 只記錄未追蹤的子檔案，有時會保留已換成目錄的原檔。
      if (source === hash) for (const p of replaced) await git(['update-index', '--force-remove', '--', p]);
      const tree = (await git(['write-tree'])).trim();
      if (mode === 'remove') {
        // update-index 寫入子檔時會連帶移除同名上層。核對實際差異後才可替換或刪除 ref。
        const allowed = new Set(selected);
        const changed = await git(['diff-tree', '-r', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', start, tree]);
        const other = changed.split('\0').filter((p) => p && !allowed.has(p));
        if (other.length) throw new GitError(t('Also select these files: {0}', other.join(', ')), null, '');
      }
      return tree;
    };
    try {
      const msg = async (c: string) => (await this.run(['log', '-1', '--format=%B', c])).trim();
      const only = mode === 'only';
      const indexTree = only ? await patchTree(base, stagedTree ?? indexCommit) : await patchTree(indexCommit, base);
      const workTree = only ? await patchTree(base, hash) : await patchTree(hash, base);
      // rm --cached 後同時擱置兩列，stash -u 會重複保存工作區版本。確認相同後只留追蹤樹那份。
      if (only && untracked.length) {
        const work = await this.treeEntries(workTree, untracked);
        const copies = await this.treeEntries(untrackedCommit, untracked);
        for (const p of untracked) {
          if (!work.has(p) || work.get(p) !== copies.get(p)) throw new GitError(t('The file changed during shelve: {0}', p), null, '');
        }
      }
      const untrackedTree = untrackedCommit && (untracked.length ? await patchTree(untrackedCommit, undefined, untracked) : (await this.run(['rev-parse', `${untrackedCommit}^{tree}`])).trim());
      const emptyTree = (await runGit(this.gitPath, ['hash-object', '-t', 'tree', '--stdin'], { cwd: this.root, input: '' })).trim();
      const baseTree = (await this.run(['rev-parse', `${base}^{tree}`])).trim();
      const hasUntracked = !!untrackedTree && untrackedTree !== emptyTree;
      if (workTree === baseTree && indexTree === baseTree && !hasUntracked) return undefined;
      const newIndex = await commitTree(indexTree, [base], await msg(indexCommit));
      const newUntracked = hasUntracked ? await commitTree(untrackedTree!, [], await msg(untrackedCommit)) : undefined;
      return await commitTree(workTree, [base, newIndex, ...(newUntracked ? [newUntracked] : [])], shelfMessage(subject, only ? this.worktree : shelfWorktree(body)));
    } finally {
      for (const f of [tmpIndex, `${tmpIndex}.lock`]) if (existsSync(f)) await fsp.rm(f, { force: true });
    }
  }

  /**
   * 把 patch（涵蓋 paths）以三方合併套用到工作區，不動使用者暫存的內容。不直接 git apply：它只看前後幾行，可能套到另一段相同的內容。
   * 有衝突時把標記留在檔案中、衝突的檔案寫進真正的 index（衝突清單與「標記已解決」需要），並丟出 ApplyConflictError；
   * 檔案另有未暫存的修改而有衝突，或其他套不上的情況，整批都不套用。
   */
  private async applyToWorktree(patch: Buffer, paths: readonly string[], args: string[] = []): Promise<void> {
    const apply = (extra: string[], env: Record<string, string>) => runGit(this.gitPath, ['apply', ...args, ...extra, '--3way', '--whitespace=nowarn', '-'], { cwd: this.root, input: patch, env });
    const staged = await this.indexEntries(paths);
    // 要新增的檔案，上層資料夾在暫存區中可能是檔案
    const folders = new Set(paths.filter((p) => !staged.has(p)).flatMap(parentFolders));
    const above = folders.size > 0 ? [...(await this.indexEntries([...new Set([...folders].map((d) => d.split('/')[0]))])).keys()].filter((p) => folders.has(p)) : [];
    /** 讓暫時的 index 與工作區相同：三方合併以它為準，也要求兩者一致 */
    const refresh = async (env: Record<string, string>) => {
      const tracked = [...staged.keys(), ...above];
      for (let i = 0; i < tracked.length; i += 200) await runGit(this.gitPath, ['add', '-u', '--', ...tracked.slice(i, i + 200)], { cwd: this.root, env: { ...env, ...LITERAL } });
    };
    // 三方合併不檢查改名與新增的目的地：已有未追蹤的檔案時會被覆蓋
    // 只改大小寫的改名，在不分大小寫的檔案系統上目的地就是原本的檔案
    const known = new Set([...staged.keys()].map((p) => pathKey(path.join(this.root, p))));
    const targets = (await runGit(this.gitPath, ['apply', ...args, '--numstat', '-z', '-'], { cwd: this.root, input: patch })).split('\0').filter(Boolean).map((l) => l.split('\t').slice(2).join('\t'));
    const taken: string[] = [];
    for (const p of targets) {
      if (known.has(pathKey(path.join(this.root, p)))) continue;
      if (await fsp.lstat(path.join(this.root, p)).then((s) => !s.isDirectory(), () => false)) taken.push(p);
    }
    if (taken.length > 0) throw new GitError(t('Already exists in the working tree, nothing was applied: {0}', taken.join(', ')), null, '');
    // 先不動工作區，只在暫時的 index 上合併
    const failed = await this.withIndexCopy(async (env) => {
      await refresh(env);
      const working = await this.indexEntries(paths, env);
      try {
        await apply(['--cached'], env);
        return undefined;
      } catch (error) {
        const after = await this.indexEntries(paths, env);
        const conflict = [...after.values()].includes('unmerged');
        return { error, conflict, edited: [...staged].filter(([p, entry]) => working.get(p) !== entry).map(([p]) => p) };
      }
    });
    if (!failed) {
      await this.withIndexCopy(async (env) => {
        await refresh(env);
        await apply([], env);
      });
      return;
    }
    if (!failed.conflict) throw failed.error;
    if (failed.edited.length > 0) throw new GitError(t('Conflicts with uncommitted changes, nothing was applied: {0}', failed.edited.join(', ')), null, '');
    await this.withIndexCopy(async (env) => {
      const before = await this.unmergedPaths(env);
      const error = await apply([], env).then(
        () => undefined,
        (e: unknown) => e,
      );
      if (error === undefined) return;
      const pathOf = (l: string) => l.slice(l.indexOf('\t') + 1);
      const unmerged = (await runGit(this.gitPath, ['ls-files', '-u', '-z'], { cwd: this.root, env }))
        .split('\0')
        .filter((l) => l && !before.includes(pathOf(l)));
      if (unmerged.length === 0) throw error;
      // 先移除一般項目（mode 0），再寫入各版本
      const conflicts = [...new Set(unmerged.map(pathOf))];
      const zero = '0'.repeat(unmerged[0].split(' ')[1].length);
      const input = [...conflicts.map((p) => `0 ${zero}\t${p}`), ...unmerged].map((l) => `${l}\0`).join('');
      await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { cwd: this.root, input });
      throw new ApplyConflictError(error, conflicts);
    });
  }

  private async unshelvePatch(hash: string, paths: string[], applied: ReadonlyMap<string, string>): Promise<Buffer> {
    const base = hash + '^1';
    const selected = new Set(paths);
    if (![...applied.keys()].some((p) => parentFolders(p).some((dir) => selected.has(dir)))) {
      return this.diffPaths([base, hash], paths);
    }
    // Git 會把上層路徑展開到已套用的子檔。重試時只比較兩側仍待套用的確切路徑。
    return this.withTempIndex(async (env) => {
      const opts = { cwd: this.root, env };
      const stage = async (ref: string) => {
        const entries = await this.treeEntries(ref, paths);
        const input = [...entries].filter(([p]) => selected.has(p)).map(([p, entry]) => `${entry}\t${p}\0`).join('');
        await runGit(this.gitPath, ['read-tree', '--empty'], opts);
        if (input) await runGit(this.gitPath, ['update-index', '-z', '--index-info'], { ...opts, input });
      };
      await stage(base);
      const before = (await runGit(this.gitPath, ['write-tree'], opts)).trim();
      await stage(hash);
      return runGitBuffer(this.gitPath, ['diff', '--cached', '--binary', ...TREE_PATCH_ARGS, before], opts);
    });
  }

  /** 二進位安全的 diff，路徑多時分批再串接 */
  private async diffPaths(range: string[], paths: string[]): Promise<Buffer> {
    const parts: Buffer[] = [];
    // Git 會展開上層路徑。分批前排除它涵蓋的子檔，避免重複套用同一段 patch。
    const selected = new Set(paths);
    const roots = [...selected].filter((p) => !parentFolders(p).some((dir) => selected.has(dir)));
    for (let i = 0; i < roots.length; i += 200) {
      parts.push(await runGitBuffer(this.gitPath, ['diff', '--binary', ...TREE_PATCH_ARGS, ...range, '--', ...roots.slice(i, i + 200)], { cwd: this.root, env: LITERAL }));
    }
    return Buffer.concat(parts);
  }

  /** 改名：以相同內容與時間建立新的 commit（訊息換成新名稱），ref 指向它 */
  async renameShelf(id: string, name: string): Promise<string> {
    assertShelfId(id);
    return this.exclusive(async () => {
      const ref = SHELF_REF + id;
      const [tree, parents, subject, authorDate, committerDate, body] = (await this.run(['log', '-1', '--format=%T%x1f%P%x1f%s%x1f%aI%x1f%cI%x1f%b', ref])).trim().split('\x1f');
      const prefix = /^(.*?)shelf:/s.exec(subject)?.[1] ?? '';
      const message = shelfMessage(`${prefix}shelf:${id} ${name.trim()}`.trim(), shelfWorktree(body));
      const args = ['commit-tree', tree, ...parents.split(' ').filter(Boolean).flatMap((p) => ['-p', p]), '-m', message];
      const hash = (await runGit(this.gitPath, args, { cwd: this.root, env: { GIT_AUTHOR_DATE: authorDate, GIT_COMMITTER_DATE: committerDate } })).trim();
      await this.run(['update-ref', '-m', 'rename shelf', ref, hash]);
      return hash;
    });
  }

  async dropShelf(id: string): Promise<void> {
    assertShelfId(id);
    await this.exclusive(() => this.run(['update-ref', '-d', SHELF_REF + id]));
  }

  /**
   * 以暫時的 index 把 patch 套用到 HEAD（不動工作區與真正的 index），回傳套用後的 tree；套不上時回傳 undefined。
   * 依序試 -p1（git 格式，a/ b/ 前綴）與 -p0（沒有前綴，例如部分 IntelliJ 的 patch）。
   */
  private async applyToHeadTree(patches: Buffer[]): Promise<{ head: string; tree: string } | undefined> {
    const head = await this.headHash();
    if (!head) return undefined;
    const tmpIndex = path.join(this.gitDir, `branchloft-patch-index-${process.pid}-${Date.now()}`);
    const git = (args: string[], input?: Buffer) => runGit(this.gitPath, args, { cwd: this.root, env: { GIT_INDEX_FILE: tmpIndex }, input });
    try {
      await git(['read-tree', head]);
      for (const patch of patches) {
        let ok = false;
        for (const strip of ['-p1', '-p0']) {
          try {
            await git(['apply', '--cached', '--binary', '--whitespace=nowarn', strip, '-'], patch);
            ok = true;
            break;
          } catch {
            // 換另一種路徑前綴再試
          }
        }
        if (!ok) return undefined;
      }
      return { head, tree: (await git(['write-tree'])).trim() };
    } finally {
      for (const f of [tmpIndex, `${tmpIndex}.lock`]) if (existsSync(f)) await fsp.rm(f, { force: true });
    }
  }

  /** patch 能否套用到這個 repo 的 HEAD（匯入時判斷 patch 屬於哪個 repo） */
  async patchAppliesToHead(patch: Buffer): Promise<boolean> {
    return !!(await this.applyToHeadTree([patch]));
  }

  /**
   * 把一或多個 patch 匯入成一筆擱置（以 HEAD 為基準，不動工作區）：新增的檔案在取回時建立。
   * 套不上 HEAD 時丟出錯誤；套用後沒有任何變更時回傳 undefined。
   */
  async importShelf(id: string, name: string, patches: Buffer[]): Promise<string | undefined> {
    assertShelfId(id);
    const applied = await this.applyToHeadTree(patches);
    if (!applied) throw new GitError(t('The patch does not apply to HEAD of this repository'), null, '');
    const { head, tree } = applied;
    const headTree = (await this.run(['rev-parse', `${head}^{tree}`])).trim();
    if (tree === headTree) return undefined;
    const branch = await this.currentBranch();
    const subject = (await this.run(['log', '-1', '--format=%h %s', head])).trim();
    const commitTree = async (t: string, parents: string[], message: string) =>
      (await runGit(this.gitPath, ['commit-tree', t, ...parents.flatMap((p) => ['-p', p]), '-m', message], { cwd: this.root })).trim();
    // 與 git stash 相同的結構：index commit（與 HEAD 相同）＋工作區 commit
    const index = await commitTree(headTree, [head], `index on ${branch}: ${subject}`);
    const hash = await commitTree(tree, [head, index], shelfMessage(`On ${branch}: shelf:${id} ${name.trim()}`.trim(), this.worktree));
    await this.exclusive(() => this.createShelfRef(id, 'import patch', hash));
    return hash;
  }

  /** 匯出成可用 git apply（或 IntelliJ）套用的 patch：已追蹤檔案的變更（只有暫存的版本有變更時用暫存的版本），加上未追蹤檔案（以新增檔的 diff 表示） */
  async shelfPatch(shelf: Pick<ShelfInfo, 'hash' | 'parents'>): Promise<Buffer> {
    if (!isHash(shelf.hash)) throw new GitError(t('Invalid shelf: {0}', shelf.hash), null, '');
    const parts = [await runGitBuffer(this.gitPath, ['diff', '--binary', ...TREE_PATCH_ARGS, `${shelf.hash}^1`, shelf.hash], { cwd: this.root })];
    const stagedOnly = (await this.getShelfFiles(shelf)).filter((f) => f.stagedOnly).map((f) => f.path);
    parts.push(await this.diffPaths([`${shelf.hash}^1`, `${shelf.hash}^2`], stagedOnly));
    const untrackedCommit = shelf.parents[2];
    if (untrackedCommit && isHash(untrackedCommit)) {
      // 未追蹤檔案的 commit 沒有 parent：--root 讓它與空的 tree 比較，每個檔案都成為新增
      parts.push(await runGitBuffer(this.gitPath, ['diff-tree', '-p', '--binary', '--root', '--no-commit-id', '-r', ...TREE_PATCH_ARGS, untrackedCommit], { cwd: this.root }));
    }
    return Buffer.concat(parts);
  }

  /** 工作區是否有可 stash 的變更（含未追蹤檔案） */
  async hasChanges(includeUntracked: boolean): Promise<boolean> {
    const out = await this.run(['status', '--porcelain', includeUntracked ? '--untracked-files=normal' : '--untracked-files=no']);
    return out.trim() !== '';
  }

  // ---------- Branch／Tag 操作 ----------

  /** 只接受完整 ref 名稱（refs/…），避免被當成選項 */
  private assertFullRef(ref: string): void {
    if (!/^refs\/(heads|remotes|tags)\/[^\0\s]+$/.test(ref)) throw new GitError(t('Invalid ref: {0}', ref), null, '');
  }

  /** 刪除 local branch；force 時即使尚未合併也刪除（-D） */
  async deleteBranch(name: string, force: boolean): Promise<void> {
    if (!(await this.isValidRefName(name, 'branch'))) throw new GitError(t('Invalid branch name: {0}', name), null, '');
    await this.run(['branch', force ? '-D' : '-d', name]);
  }

  /** 刪除遠端 branch（git push <remote> --delete <branch>） */
  async deleteRemoteBranch(remote: string, branch: string): Promise<void> {
    await this.assertRemote(remote);
    if (!(await this.isValidRefName(branch, 'branch'))) throw new GitError(t('Invalid branch name: {0}', branch), null, '');
    await this.run(['push', remote, '--delete', `refs/heads/${branch}`]);
  }

  async deleteTag(name: string): Promise<void> {
    if (!(await this.isValidRefName(name, 'tag'))) throw new GitError(t('Invalid tag name: {0}', name), null, '');
    await this.run(['tag', '-d', name]);
  }

  async pushTag(remote: string, name: string): Promise<void> {
    await this.assertRemote(remote);
    if (!(await this.isValidRefName(name, 'tag'))) throw new GitError(t('Invalid tag name: {0}', name), null, '');
    await this.run(['push', remote, `refs/tags/${name}`]);
  }

  async renameBranch(oldName: string, newName: string): Promise<void> {
    if (!(await this.isValidRefName(oldName, 'branch')) || !(await this.isValidRefName(newName, 'branch'))) throw new GitError(t('Invalid branch name: {0}', newName), null, '');
    await this.run(['branch', '-m', oldName, newName]);
  }

  /** 把 ref 合併到目前 branch（不開編輯器，使用預設 merge message） */
  async merge(ref: string): Promise<void> {
    this.assertFullRef(ref);
    await this.run(['merge', '--no-edit', ref]);
  }

  /** 把目前 branch rebase 到 ref 上 */
  async rebase(ref: string): Promise<void> {
    this.assertFullRef(ref);
    await this.run(['rebase', ref]);
  }

  /**
   * 更新 local branch：目前 branch 時執行 pull；其他 branch 則從 upstream fast-forward（不切換 branch）。
   */
  async updateBranch(branch: string): Promise<void> {
    if (!(await this.isValidRefName(branch, 'branch'))) throw new GitError(t('Invalid branch name: {0}', branch), null, '');
    const remote = (await this.tryRun(['config', '--get', `branch.${branch}.remote`]))?.trim();
    const merge = (await this.tryRun(['config', '--get', `branch.${branch}.merge`]))?.trim();
    if (!remote || !merge?.startsWith('refs/heads/')) throw new GitError(t('{0} has no upstream', branch), null, '');
    const current = (await this.tryRun(['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim();
    if (current === branch) return this.pull();
    await this.assertRemote(remote);
    // 沒有 + 前綴：只允許 fast-forward
    await this.run(['fetch', remote, `${merge}:refs/heads/${branch}`]);
  }

  /** 兩個 revision 之間的檔案差異（a → b） */
  async diffBetween(a: string, b: string): Promise<ChangedFile[]> {
    if (!isHash(a) || !isHash(b)) return [];
    return parseNameStatusZ(await this.run(['diff', '-M', '--ignore-submodules=none', '--name-status', '-z', a, b, '--']));
  }

  /** ref 解析成 commit hash */
  async resolve(ref: string): Promise<string | undefined> {
    if (ref !== 'HEAD') this.assertFullRef(ref);
    return (await this.tryRun(['rev-parse', '-q', '--verify', `${ref}^{commit}`]))?.trim() || undefined;
  }

  private async assertRemote(remote: string): Promise<void> {
    const remotes = ((await this.tryRun(['remote'])) ?? '').split('\n').map((s) => s.trim());
    if (!remote || !remotes.includes(remote)) throw new GitError(t('Unknown remote: {0}', remote), null, '');
  }

  /** 指定 commit 與目前工作區（含未 stage 的修改）之間的差異檔案 */
  async diffWithWorkingTree(hash: string): Promise<ChangedFile[]> {
    if (!isHash(hash)) return [];
    return parseNameStatusZ(await this.run(['diff', '-M', '--name-status', '-z', hash, '--']));
  }

  async checkout(target: string, opts: { track?: boolean; detach?: boolean } = {}): Promise<void> {
    // 防止以 '-' 開頭的值被當成選項
    if (!target || target.startsWith('-')) throw new GitError(t('Invalid checkout target: {0}', target), null, '');
    if (opts.track) await this.run(['switch', '--track', target]);
    else if (opts.detach) await this.run(['switch', '--detach', target]);
    else await this.run(['switch', '--no-guess', target]);
  }
}
