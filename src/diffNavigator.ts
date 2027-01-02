// 原生 diff 分頁的檔案切換：上一個、下一個，以及列出這次所有檔案的清單（對應 IntelliJ 的「6/10 files」）。
// 記錄、提交視窗、擱置、儲藏與對話框開的 diff 共用
import * as path from 'node:path';
import * as vscode from 'vscode';
import { t } from './i18n';
import type { FileStatus, RootFile } from './shared/protocol';

export interface DiffTarget {
  left: vscode.Uri;
  right: vscode.Uri;
  title: string;
}

export interface DiffEntry {
  root: string;
  /** repo 名稱：檔案跨多個 repo 時，清單以此分組 */
  repo: string;
  path: string;
  oldPath?: string;
  status: FileStatus;
  /** 開啟時才取得兩側內容的位置；undefined 表示已無法開啟（例如 repo 已移除） */
  target: () => DiffTarget | undefined | Promise<DiffTarget | undefined>;
}

/** webview 傳來的檔案清單與開啟的檔案在其中的位置；清單沒有這個檔案時只留它自己 */
export function filesAround<T extends { path: string; untracked?: boolean }>(files: RootFile<T>[] | undefined, root: string, file: T): { list: RootFile<T>[]; index: number } {
  // 儲藏中可能有同一路徑的刪除與未追蹤檔案
  const index = (files ?? []).findIndex((f) => f.root === root && f.file.path === file.path && !!f.file.untracked === !!file.untracked);
  return files && index >= 0 ? { list: files, index } : { list: [{ root, file }], index: 0 };
}

const STATUS_ICON: Partial<Record<FileStatus, string>> = { A: 'diff-added', C: 'diff-added', D: 'diff-removed', R: 'diff-renamed' };

interface FileItem extends vscode.QuickPickItem {
  index?: number;
}

/** 清單項目：依 repo（跨 repo 時）與資料夾分組，組別依第一個檔案的順序排列 */
export function fileItems(entries: readonly DiffEntry[], current: number): FileItem[] {
  const multiRepo = new Set(entries.map((e) => e.root)).size > 1;
  const groups = new Map<string, { label: string; items: FileItem[] }>();
  entries.forEach((e, index) => {
    const dir = path.posix.dirname(e.path);
    const label = [multiRepo ? e.repo : '', dir === '.' ? '' : dir].filter(Boolean).join(' / ');
    const key = `${e.root}\0${dir}`;
    const group = groups.get(key) ?? { label, items: [] };
    groups.set(key, group);
    const notes = [e.oldPath ? `← ${e.oldPath}` : '', index === current ? t('Current file') : ''].filter(Boolean);
    group.items.push({ label: `$(${STATUS_ICON[e.status] ?? 'diff-modified'}) ${path.posix.basename(e.path)}`, description: notes.join('  '), index });
  });
  return [...groups.values()].flatMap((g) => [{ label: g.label, kind: vscode.QuickPickItemKind.Separator }, ...g.items]);
}

export class DiffNavigator implements vscode.Disposable {
  private entries: readonly DiffEntry[] = [];
  private index = 0;
  /** 目前這組檔案開啟的 diff，用來辨識分頁 */
  private shown: DiffTarget | undefined;
  /** 開啟中的 diff：連續按 ← → 時依序處理 */
  private queue: Promise<void> = Promise.resolve();
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    // 按鈕只在「這組檔案的 diff」是目前分頁時顯示
    const tabs = vscode.window.tabGroups;
    if (tabs) this.disposables.push(tabs.onDidChangeTabs(() => this.updateContext()), tabs.onDidChangeTabGroups(() => this.updateContext()));
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }

  /** 開啟 entries 中的第 index 個檔案；兩個以上時可在 diff 內切換 */
  open(entries: readonly DiffEntry[], index: number, viewColumn?: vscode.ViewColumn): Promise<void> {
    return this.enqueue(async () => {
      await this.show(entries, index, viewColumn);
    });
  }

  /** 切換到上一個／下一個檔案 */
  step(delta: 1 | -1): Promise<void> {
    return this.enqueue(async () => {
      if (!this.isActive()) return;
      const next = this.index + delta;
      if (next < 0 || next >= this.entries.length) {
        vscode.window.setStatusBarMessage(delta > 0 ? t('Last changed file') : t('First changed file'), 2000);
        return;
      }
      if (!(await this.show(this.entries, next))) return;
      vscode.window.setStatusBarMessage(`${next + 1}/${this.entries.length} ${this.entries[next].path}`, 2500);
    });
  }

  /** 列出這次的所有檔案，選取後切換過去 */
  async pick(): Promise<void> {
    if (!this.isActive()) return;
    const entries = this.entries;
    const index = await new Promise<number | undefined>((resolve) => {
      const box = vscode.window.createQuickPick<FileItem>();
      box.title = `${t('Changed Files')} (${this.index + 1}/${entries.length})`;
      box.placeholder = t('Go to a changed file');
      box.items = fileItems(entries, this.index);
      box.activeItems = box.items.filter((i) => i.index === this.index);
      box.onDidAccept(() => {
        resolve(box.selectedItems[0]?.index);
        box.hide();
      });
      box.onDidHide(() => {
        resolve(undefined);
        box.dispose();
      });
      box.show();
    });
    // 清單開著時可能已從別處開了另一組檔案
    if (index === undefined || entries !== this.entries) return;
    await this.enqueue(async () => {
      if (entries === this.entries) await this.show(entries, index);
    });
  }

  private enqueue(run: () => Promise<void>): Promise<void> {
    const next = this.queue.then(run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async show(entries: readonly DiffEntry[], index: number, viewColumn?: vscode.ViewColumn): Promise<boolean> {
    const target = await entries[index].target();
    if (!target) return false;
    const title = entries.length > 1 ? `${target.title} · ${index + 1}/${entries.length}` : target.title;
    try {
      await vscode.commands.executeCommand('vscode.diff', target.left, target.right, title, { preview: true, viewColumn });
      this.entries = entries;
      this.index = index;
      this.shown = { ...target, title };
      return true;
    } finally {
      this.updateContext();
    }
  }

  /** 目前分頁是否為這組檔案的 diff（無法判斷分頁時視為是） */
  private isActive(): boolean {
    const shown = this.shown;
    if (!shown || this.entries.length < 2) return false;
    const tabs = vscode.window.tabGroups;
    if (!tabs) return true;
    const tab = tabs.activeTabGroup?.activeTab;
    if (tab?.input instanceof vscode.TabInputTextDiff) return tab.input.original.toString() === shown.left.toString() && tab.input.modified.toString() === shown.right.toString();
    // 圖片等非文字 diff 的分頁沒有 input，只能比對標題
    return !!tab && tab.input === undefined && tab.label === shown.title;
  }

  private updateContext(): void {
    void vscode.commands.executeCommand('setContext', 'branchloft.diffNav', this.isActive());
  }
}
