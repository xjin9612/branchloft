// 提交視窗的「擱置」分頁：上方是擱置清單（一筆可能跨多個 repo，可多選刪除），下方是選取那筆的檔案（依 repo 分組，可多選）。
// 取回一律經過取回對話框：勾選 repo／檔案、放進哪個 changelist、取回後是否從擱置移除。
import type { ShelfGroup, ToWebview } from '../shared/protocol';
import { clear, el, formatDate, icon, iconButton, isContextMenuKey, openContextMenuFor, showMenu, type MenuItem } from './dom';
import { FileTree, type FileGroup, type FileGrouping } from './fileTree';
import { plural, t } from './l10n';
import { openUnshelveDialog, shelfFileKey, type ShelfFile } from './unshelveDialog';
import { post } from './vscodeApi';

export interface ShelfPaneOptions {
  grouping?: Partial<FileGrouping>;
  onGroupChange: (g: FileGrouping) => void;
  /** 目前的 changelist 名稱（取回對話框的建議） */
  changelists: () => string[];
}


export function createShelfPane(container: HTMLElement, opts: ShelfPaneOptions) {
  let groups: ShelfGroup[] = [];
  let repoNames: Record<string, string> = {};
  /** 目前顯示檔案的那一筆（也是 Shift 多選的起點） */
  let selId: string | undefined;
  /** 多選的擱置；空的時候以 selId 為唯一選取 */
  const multi = new Set<string>();
  let files: { id: string; repos: { root: string; files: ShelfFile[] }[] } | undefined;
  /** 等檔案清單載入後要開的取回對話框（依序取回多筆時帶著剩下的 id） */
  let pendingDialog: { id: string; preselect?: Set<string>; next?: string[] } | undefined;
  /** 依序取回：已送出上一筆，等它完成後要接著取回的 id；使用者另外開始取回或離開分頁時清除 */
  let awaitingNext: string[] | undefined;
  /** 依序取回多筆的總數（標題顯示第幾筆） */
  let sequenceTotal = 0;
  let loadReq = 0;
  let filesReq = 0;
  let seq = 1;
  const repoName = (root: string) => repoNames[root] ?? root.split(/[\\/]/).pop() ?? root;
  const selected = () => groups.find((g) => g.id === selId);
  const selectedIds = () => (multi.size > 0 ? groups.filter((g) => multi.has(g.id)).map((g) => g.id) : selId ? [selId] : []);

  const list = el('div', { className: 'tree stash-list shelf-list', attrs: { tabindex: '0' } });
  const filesTitle = el('div', { className: 'push-files-title muted stash-files-title', text: t('Changed Files') });
  const fileTree: FileTree = new FileTree({
    reportFocus: true,
    multiSelect: true,
    grouping: opts.grouping ?? { directory: true, repository: true, module: false },
    onGroupChange: opts.onGroupChange,
    repoName,
    onOpen: (g, file, all) => {
      if (files) post({ type: 'shelfOpenDiff', id: files.id, root: g.root, file, files: all });
    },
    fileMenu: (): MenuItem[] => {
      const id = files?.id;
      if (!id) return [];
      const picked: { group: FileGroup; file: ShelfFile }[] = fileTree.selectedFiles();
      return [
        { label: t('Show Diff'), keybinding: 'Enter', disabled: picked.length !== 1, action: () => fileTree.openSelected() },
        { label: picked.length > 1 ? t('Unshelve {0} Files…', picked.length) : t('Unshelve…'), action: () => openSingle(id, new Set(picked.map((p) => shelfFileKey(p.group.root, p.file)))) },
      ];
    },
  });
  fileTree.element.classList.add('stash-files');
  const filesBar = el(
    'div',
    { className: 'pane-toolbar stash-files-toolbar' },
    iconButton('diff', t('Show Diff (Enter)'), () => fileTree.openSelected()),
    fileTree.groupButton,
    filesTitle,
    el('div', { className: 'toolbar-spacer' }),
    iconButton('expand-all', t('Expand All'), () => fileTree.expandAll()),
    iconButton('collapse-all', t('Collapse All'), () => fileTree.collapseAll()),
  );
  const bar = el(
    'div',
    { className: 'pane-toolbar commit-toolbar' },
    iconButton('refresh', t('Refresh'), () => load()),
    el('div', { className: 'toolbar-sep-h' }),
    iconButton('pop', t('Unshelve…'), () => unshelveSelected()),
    iconButton('trash', t('Delete…'), () => dropSelected()),
    el('div', { className: 'toolbar-spacer' }),
    iconButton('add', t('Import Patches…'), () => post({ type: 'shelfImport' })),
  );
  container.append(bar, list, el('div', { className: 'stash-files-pane' }, filesBar, fileTree.element));

  list.addEventListener('keydown', (e) => {
    const i = groups.findIndex((g) => g.id === selId);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = groups[Math.max(0, Math.min(groups.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (!next) return;
      e.preventDefault();
      multi.clear();
      select(next.id);
      list.querySelector('.tree-row.selected')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      unshelveSelected();
    } else if (e.key === 'Delete') {
      e.preventDefault();
      dropSelected();
    } else if (isContextMenuKey(e)) {
      e.preventDefault();
      openContextMenuFor(list.querySelector('.tree-row.selected'));
    }
  });

  /** 取回選取的擱置；多筆時由舊到新逐筆開取回對話框（有衝突、失敗或取消就停） */
  function unshelveSelected(): void {
    const ids = selectedIds().reverse();
    if (ids.length === 0) return;
    awaitingNext = undefined;
    sequenceTotal = ids.length;
    openDialog(ids[0], undefined, ids.slice(1));
  }

  function dropSelected(): void {
    const ids = selectedIds();
    if (ids.length > 0) post({ type: 'shelfDrop', ids });
  }

  /** 只取回一筆（不是依序取回） */
  function openSingle(id: string, preselect?: Set<string>): void {
    awaitingNext = undefined;
    sequenceTotal = 0;
    openDialog(id, preselect);
  }

  /** 重新讀取檔案後才開對話框：畫面上的清單可能已過期（剛取回過，或工作區多了同名檔案） */
  function openDialog(id: string, preselect?: Set<string>, next: string[] = []): void {
    if (!groups.some((g) => g.id === id)) {
      // 這一筆已不存在：直接處理下一筆
      if (next.length > 0) openDialog(next[0], undefined, next.slice(1));
      return;
    }
    pendingDialog = { id, preselect, next };
    multi.clear();
    selId = id;
    render();
    requestFiles();
  }

  /** 不再開等待中的對話框；依序取回時告知剩下的沒有取回 */
  function cancelPending(): void {
    const p = pendingDialog;
    pendingDialog = undefined;
    if (p?.next?.length) post({ type: 'shelfUnshelveStopped', ids: [p.id, ...p.next] });
  }

  /** 等待中的那一筆已不存在：處理下一筆 */
  function skipPending(): void {
    const next = pendingDialog?.next ?? [];
    pendingDialog = undefined;
    if (next.length > 0) openDialog(next[0], undefined, next.slice(1));
  }

  function showDialog(g: ShelfGroup, repos: { root: string; files: ShelfFile[] }[], preselect: Set<string> | undefined, next: string[]): void {
    const total = next.length > 0 || sequenceTotal > 1 ? sequenceTotal : 0;
    const { id } = g;
    openUnshelveDialog(
      {
        name: g.name || t('Shelved Changes'),
        repos: repos.map((r) => ({ root: r.root, name: repoName(r.root), files: r.files })),
        preselect,
        changelists: opts.changelists(),
        step: total > 1 ? { index: total - next.length, total } : undefined,
      },
      (r) => {
        awaitingNext = next.length > 0 ? next : undefined;
        post({ type: 'shelfUnshelve', id, paths: r.paths, remove: r.remove, overwrite: r.overwrite, changelist: r.changelist || undefined, next: awaitingNext });
      },
      () => {
        // 依序取回中按取消：這一筆與剩下的都不取回
        if (next.length > 0) post({ type: 'shelfUnshelveStopped', ids: [id, ...next] });
      },
    );
  }

  function menuFor(g: ShelfGroup): MenuItem[] {
    const ids = selectedIds();
    if (ids.length > 1) {
      return [
        { label: t('Unshelve {0} Entries…', ids.length), action: () => unshelveSelected() },
        '-',
        { label: t('Delete {0} Entries…', ids.length), action: () => dropSelected() },
      ];
    }
    return [
      { label: t('Unshelve…'), action: () => openSingle(g.id) },
      { label: t('Export Patch…'), action: () => post({ type: 'shelfExport', id: g.id }) },
      '-',
      { label: t('Rename…'), action: () => post({ type: 'shelfRename', id: g.id }) },
      { label: t('Delete…'), action: () => dropSelected() },
    ];
  }

  function select(id: string): void {
    if (pendingDialog?.id !== id) cancelPending();
    if (selId === id) {
      render();
      return;
    }
    selId = id;
    render();
    requestFiles();
  }

  /** 清單點選：Ctrl 切換、Shift 從目前那筆延伸；一般點選只選這一筆 */
  function clickSelect(id: string, e: MouseEvent): void {
    if (e.shiftKey && selId) {
      const a = groups.findIndex((g) => g.id === selId);
      const b = groups.findIndex((g) => g.id === id);
      if (!(e.ctrlKey || e.metaKey)) multi.clear();
      for (const g of groups.slice(Math.min(a, b), Math.max(a, b) + 1)) multi.add(g.id);
      render();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (multi.size === 0 && selId) multi.add(selId);
      if (multi.has(id)) multi.delete(id);
      else multi.add(id);
      select(id);
      return;
    }
    multi.clear();
    select(id);
  }

  function load(): void {
    loadReq = seq++;
    post({ type: 'shelfLoad', requestId: loadReq });
  }

  function render(): void {
    clear(list);
    if (groups.length === 0) {
      const importLink = el('a', { className: 'link', text: t('Import patches…'), attrs: { href: '#' } });
      importLink.addEventListener('click', (e) => {
        e.preventDefault();
        post({ type: 'shelfImport' });
      });
      list.append(el('div', { className: 'empty-text' }, t('No shelved changes'), el('br'), el('span', { className: 'muted', text: t('Select files in the Commit tab and choose Shelve Changes… to set them aside.') }), el('br'), importLink));
      return;
    }
    for (const g of groups) {
      const repos = g.entries.map((e) => repoName(e.root));
      const where = repos.length > 1 ? plural(repos.length, '{0} repository', '{0} repositories') : repos[0];
      const isSel = multi.size > 0 ? multi.has(g.id) : g.id === selId;
      const row = el(
        'div',
        { className: `tree-row${isSel ? ' selected' : ''}`, title: `${g.name}\n${repos.join('\n')}\n${formatDate(g.time)}` },
        icon('shelve'),
        el('span', { className: 'tree-label', text: g.name || t('Shelved Changes') }),
        el('span', { className: 'tree-count', text: [where, formatDate(g.time)].join(' · ') }),
      );
      row.style.paddingLeft = '6px';
      row.addEventListener('click', (e) => clickSelect(g.id, e));
      row.addEventListener('dblclick', () => openSingle(g.id));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        // 在多選範圍內按右鍵：維持多選
        if (!multi.has(g.id)) {
          multi.clear();
          select(g.id);
        }
        showMenu(e.clientX, e.clientY, menuFor(g));
      });
      list.append(row);
    }
  }

  function requestFiles(): void {
    const g = selected();
    if (!g) {
      files = undefined;
      filesTitle.textContent = t('Changed Files');
      fileTree.setEmpty('');
      return;
    }
    if (files?.id !== g.id) fileTree.setLoading();
    filesTitle.textContent = g.name || t('Shelved Changes');
    filesReq = seq++;
    post({ type: 'shelfFiles', requestId: filesReq, id: g.id });
  }

  return {
    load,
    /** 切到其他分頁：不再自動開取回對話框 */
    leave() {
      awaitingNext = undefined;
      cancelPending();
    },
    /** 依序取回多筆：上一筆順利取回，開下一筆 */
    onNext(ids: string[]) {
      if (awaitingNext?.join() !== ids.join()) {
        post({ type: 'shelfUnshelveStopped', ids });
        return;
      }
      awaitingNext = undefined;
      openDialog(ids[0], undefined, ids.slice(1));
    },
    onData(m: Extract<ToWebview, { type: 'shelfData' }>) {
      if (m.requestId !== loadReq) return;
      groups = m.groups;
      repoNames = m.repoNames;
      for (const id of [...multi]) if (!groups.some((g) => g.id === id)) multi.delete(id);
      if (selId && !groups.some((g) => g.id === selId)) selId = undefined;
      selId ??= groups[0]?.id;
      files = undefined;
      render();
      requestFiles();
      if (pendingDialog && !groups.some((g) => g.id === pendingDialog?.id)) skipPending();
    },
    onFiles(m: Extract<ToWebview, { type: 'shelfFiles' }>) {
      if (m.requestId !== filesReq || m.id !== selId) return;
      const same = files?.id === m.id;
      files = { id: m.id, repos: m.repos };
      // 每個 repo：追蹤中的變更在上，未追蹤的檔案另成一組（與儲藏分頁相同）
      const fileGroups: FileGroup[] = [];
      for (const r of m.repos) {
        const tracked = r.files.filter((f) => !f.untracked);
        const untracked = r.files.filter((f) => f.untracked);
        if (tracked.length > 0 || untracked.length === 0) fileGroups.push({ root: r.root, files: tracked });
        if (untracked.length > 0) fileGroups.push({ root: r.root, files: untracked, section: t('Untracked Files') });
      }
      fileTree.setGroups(fileGroups, same);
      if (pendingDialog?.id === m.id) {
        const { preselect, next } = pendingDialog;
        const g = selected();
        if (!g || m.repos.length === 0) skipPending();
        else {
          pendingDialog = undefined;
          showDialog(g, m.repos, preselect, next ?? []);
        }
      }
    },
  };
}
