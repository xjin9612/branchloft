// 「前往 Hash／分支／標籤」：輸入名稱或 hash 開頭，選一項就在記錄中選取
import { el, icon, type IconName } from './dom';
import { t } from './l10n';

export interface GotoItem {
  label: string;
  detail?: string;
  icon: IconName;
  go: () => void;
}

export interface GotoConfig {
  anchor: HTMLElement;
  /** 依輸入文字列出候選 */
  search: (query: string) => GotoItem[];
  /** 按 Enter 但沒有候選 */
  onMissing: (query: string) => void;
}

const LIMIT = 200;
let current: { close: () => void; refresh: () => void } | undefined;

export function closeGoto(): void {
  current?.close();
}

/** 記錄重新載入後更新候選；輸入的文字與選到的項目保留 */
export function refreshGoto(): void {
  current?.refresh();
}

export function openGoto(cfg: GotoConfig): void {
  closeGoto();
  const input = el('input', { className: 'picker-input', attrs: { type: 'text', spellcheck: 'false', placeholder: t('Hash, branch or tag'), 'aria-label': t('Hash, branch or tag') } });
  const list = el('div', { className: 'picker-list', attrs: { role: 'listbox' } });
  const popup = el('div', { className: 'picker goto' }, input, list);
  let items: GotoItem[] = [];
  let active = 0;

  const close = () => {
    document.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('blur', close);
    popup.remove();
    current = undefined;
  };
  const onOutside = (e: MouseEvent) => {
    if (!popup.contains(e.target as Node)) close();
  };
  const pick = (item: GotoItem) => {
    close();
    item.go();
  };
  const render = () => {
    list.replaceChildren(
      ...items.map((item, i) => {
        const row = el(
          'div',
          { className: `picker-item${i === active ? ' active' : ''}`, attrs: { role: 'option', 'aria-selected': String(i === active) } },
          icon(item.icon, 'picker-icon'),
          el('span', { className: 'picker-value', text: item.label }),
          item.detail ? el('span', { className: 'picker-detail', text: item.detail }) : null,
        );
        row.addEventListener('mousedown', (e) => {
          e.preventDefault();
          pick(item);
        });
        return row;
      }),
    );
    if (items.length === 0) list.append(el('div', { className: 'picker-empty', text: t('No matches') }));
    list.querySelector('.picker-item.active')?.scrollIntoView({ block: 'nearest' });
  };
  const update = () => {
    items = cfg.search(input.value.trim()).slice(0, LIMIT);
    active = 0;
    render();
  };
  const refresh = () => {
    const before = items[active];
    items = cfg.search(input.value.trim()).slice(0, LIMIT);
    active = Math.max(0, items.findIndex((x) => x.label === before?.label && x.detail === before.detail));
    render();
  };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter') {
      const query = input.value.trim();
      if (items[active]) pick(items[active]);
      else if (query) {
        close();
        cfg.onMissing(query);
      }
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && items.length > 0) {
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });

  document.body.append(popup);
  const r = cfg.anchor.getBoundingClientRect();
  const width = Math.min(420, window.innerWidth - 16);
  popup.style.width = `${width}px`;
  popup.style.left = `${Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8))}px`;
  popup.style.top = `${r.bottom + 2}px`;
  popup.style.maxHeight = `${Math.max(120, window.innerHeight - r.bottom - 10)}px`;
  document.addEventListener('mousedown', onOutside, true);
  window.addEventListener('blur', close);
  current = { close, refresh };
  update();
  input.focus();
}
