// 取回擱置的對話框（對應 IntelliJ 的 Unshelve Changes）：勾選要取回的 repo 與檔案、放進哪個 changelist、取回後是否從擱置移除
import type { StashFile } from '../shared/protocol';
import { missingShelfFiles, shelfPaths } from '../shared/shelf';
import { el, icon } from './dom';
import { fileIcon, statusLetter } from './fileIcons';
import { plural, t } from './l10n';

export type ShelfFile = StashFile & { exists?: boolean };

export interface UnshelveDialogInput {
  name: string;
  repos: { root: string; name: string; files: ShelfFile[] }[];
  /** 子模組不提供勾選。已存在的未追蹤檔案不預選（勾選即覆蓋）。 */
  preselect?: ReadonlySet<string>;
  /** 既有 changelist 的名稱（輸入框的建議） */
  changelists: string[];
  /** 依序取回多筆時目前是第幾筆（標題顯示 1/3） */
  step?: { index: number; total: number };
}

export interface UnshelveDialogResult {
  /** 各 repo 要取回的路徑（rename 含新舊路徑） */
  paths: { root: string; paths: string[]; untracked: string[] }[];
  remove: boolean;
  /** 工作區已存在、使用者勾選要覆蓋的檔案 */
  overwrite: { root: string; paths: string[] }[];
  changelist: string;
}

export const shelfFileKey = (root: string, f: ShelfFile) => `${root}\0${f.untracked ? 'new' : 'tracked'}\0${f.path}`;

let closeOpenDialog: (() => void) | undefined;

export function openUnshelveDialog(input: UnshelveDialogInput, onDone: (result: UnshelveDialogResult) => void, onCancel?: () => void): void {
  closeOpenDialog?.();
  const checked = new Set<string>();
  for (const r of input.repos) {
    for (const f of r.files) {
      const k = shelfFileKey(r.root, f);
      if (!f.manual && !f.exists && (!input.preselect || input.preselect.has(k))) checked.add(k);
    }
  }

  const list = el('div', { className: 'paths-tree unshelve-tree', attrs: { role: 'tree', 'aria-label': t('Files to unshelve') } });
  const summary = el('div', { className: 'muted unshelve-summary' });
  const listInput = el('input', { className: 'text-input unshelve-changelist', attrs: { type: 'text', spellcheck: 'false', list: 'unshelve-changelists', 'aria-label': t('Changelist') } });
  listInput.value = input.name;
  const datalist = el('datalist', { attrs: { id: 'unshelve-changelists' } }, ...input.changelists.map((n) => el('option', { attrs: { value: n } })));
  const removeBox = el('input', { attrs: { type: 'checkbox', id: 'unshelve-remove' } });
  removeBox.checked = true;
  const ok = el('button', { className: 'button primary', text: t('Unshelve'), attrs: { type: 'button' } });
  const cancel = el('button', { className: 'button secondary dialog-cancel', text: t('Cancel'), attrs: { type: 'button' } });

  const box = (on: boolean, partial = false) => {
    const b = el('input', { attrs: { type: 'checkbox' } });
    b.checked = on;
    b.indeterminate = partial;
    return b;
  };

  function render(): void {
    const scroll = list.scrollTop;
    list.replaceChildren();
    for (const r of input.repos) {
      const keys = r.files.filter((f) => !f.manual).map((f) => shelfFileKey(r.root, f));
      const n = keys.filter((k) => checked.has(k)).length;
      const repoBox = box(n === keys.length && n > 0, n > 0 && n < keys.length);
      repoBox.disabled = keys.length === 0;
      repoBox.setAttribute('aria-label', r.name);
      repoBox.addEventListener('change', () => {
        for (const k of keys) {
          if (repoBox.checked) checked.add(k);
          else checked.delete(k);
        }
        render();
      });
      list.append(el('label', { className: 'tree-row unshelve-repo' }, repoBox, icon('repo'), el('span', { className: 'tree-label', text: r.name }), el('span', { className: 'tree-count', text: plural(keys.length, '{0} file', '{0} files') })));
      for (const f of r.files) {
        const k = shelfFileKey(r.root, f);
        const b = box(checked.has(k));
        b.disabled = !!f.manual;
        b.setAttribute('aria-label', f.path);
        b.addEventListener('change', () => {
          if (b.checked) checked.add(k);
          else checked.delete(k);
          render();
        });
        const row = el(
          'label',
          { className: 'tree-row unshelve-file', title: f.manual ?? (f.oldPath ? `${f.oldPath} → ${f.path}` : f.path) },
          b,
          fileIcon(f.path),
          el('span', { className: 'tree-label', text: f.path }),
          f.exists ? el('span', { className: 'tree-count unshelve-exists', text: t('already exists; check to overwrite') }) : null,
          f.stagedOnly ? el('span', { className: 'tree-count', text: t('staged version only') }) : null,
          statusLetter(f.untracked ? 'untracked' : f.status),
        );
        row.style.paddingLeft = '26px';
        list.append(row);
        if (f.manual) {
          const hint = el('div', { className: 'muted', text: f.manual });
          hint.style.overflowWrap = 'anywhere';
          hint.style.whiteSpace = 'normal';
          hint.style.paddingLeft = '26px';
          list.append(hint);
        }
      }
    }
    list.scrollTop = scroll;
    const count = checked.size;
    const missing = input.repos.flatMap((r) => {
      const files = r.files.filter((f) => checked.has(shelfFileKey(r.root, f)));
      return missingShelfFiles(r.files, new Set(files.filter((f) => !f.untracked).flatMap(shelfPaths)),
        new Set(files.filter((f) => f.untracked).map((f) => f.path)));
    });
    summary.textContent = missing.length ? t('Also select these files: {0}', missing.join(', '))
      : count > 0 ? plural(count, '{0} file selected', '{0} files selected') : t('No files selected');
    ok.disabled = count === 0 || missing.length > 0;
    summary.title = missing.length ? summary.textContent : '';
  }

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    closeOpenDialog = undefined;
  };
  const cancelDialog = () => {
    close();
    onCancel?.();
  };
  const finish = () => {
    if (ok.disabled) return;
    const paths: UnshelveDialogResult['paths'] = [];
    const overwrite: { root: string; paths: string[] }[] = [];
    for (const r of input.repos) {
      const files = r.files.filter((f) => checked.has(shelfFileKey(r.root, f)));
      if (files.length === 0) continue;
      const existing = files.filter((f) => f.exists).map((f) => f.path);
      if (existing.length > 0) overwrite.push({ root: r.root, paths: existing });
      paths.push({
        root: r.root,
        paths: [...new Set(files.filter((f) => !f.untracked).flatMap(shelfPaths))],
        untracked: files.filter((f) => f.untracked).map((f) => f.path),
      });
    }
    close();
    onDone({ paths, remove: removeBox.checked, overwrite, changelist: listInput.value.trim() });
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelDialog();
    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      finish();
    }
  };
  ok.addEventListener('click', finish);
  cancel.addEventListener('click', cancelDialog);

  const dialog = el(
    'div',
    { className: 'push-dialog paths-dialog unshelve-dialog', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('Unshelve Changes') } },
    el('div', { className: 'push-header', text: input.step ? `${t('Unshelve "{0}"', input.name)} (${input.step.index}/${input.step.total})` : t('Unshelve "{0}"', input.name) }),
    list,
    el(
      'div',
      { className: 'unshelve-options' },
      el('label', { className: 'unshelve-option' }, el('span', { text: t('Changelist') }), listInput, datalist),
      el('label', { className: 'unshelve-option settings-check', attrs: { for: 'unshelve-remove' } }, removeBox, t('Remove unshelved files from the Shelf')),
    ),
    el('div', { className: 'push-footer' }, summary, el('div', { className: 'toolbar-spacer' }), cancel, ok),
  );
  const overlay = el('div', { className: 'modal-overlay unshelve-overlay' }, dialog);
  document.body.append(overlay);
  document.addEventListener('keydown', onKey, true);
  closeOpenDialog = close;
  render();
  ok.focus();
}
