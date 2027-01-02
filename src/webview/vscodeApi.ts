// VS Code webview API 包裝
import type { ToExtension, ToWebview } from '../shared/protocol';

interface VsCodeApi<S> {
  postMessage(msg: unknown): void;
  getState(): S | undefined;
  setState(state: S): void;
}

declare function acquireVsCodeApi<S>(): VsCodeApi<S>;

const api = acquireVsCodeApi<unknown>();

// webview 的按鍵會轉給 VS Code 比對快速鍵（所以 F4 這類自訂快速鍵在 webview 內也有效）。
// webview 已處理的按鍵（preventDefault）不再往外傳，避免同一個按鍵兩邊都動作：
// 例如使用者把 Shift+F10 綁成「執行工作」時，右鍵選單和工作清單會同時跳出來。
// VS Code 的轉送監聽掛在 window（冒泡階段），在 document 攔下即可；延後註冊，讓各頁面掛在 document 的處理先執行。
setTimeout(() => {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) e.stopPropagation();
  });
});

export function post(msg: ToExtension): void {
  api.postMessage(msg);
}

export function loadState<S>(): S | undefined {
  return api.getState() as S | undefined;
}

export function saveState<S>(state: S): void {
  api.setState(state);
}

// 清單更新時會重建各列。按下與放開之間換掉那一列，瀏覽器就不會送出 click／dblclick，所以按住左鍵時先收著訊息。
let held = false;
const handlers: ((m: ToWebview) => void)[] = [];
const waiting: ToWebview[] = [];

/** 拖曳捲軸時照常更新：捲動途中需要載入後續資料 */
function onScrollbar(e: MouseEvent): boolean {
  const t = e.target;
  return t instanceof Element && (e.offsetX >= t.clientWidth || e.offsetY >= t.clientHeight) && (t.scrollHeight > t.clientHeight || t.scrollWidth > t.clientWidth);
}

function deliver(m: ToWebview): void {
  for (const fn of handlers) fn(m);
}

function flush(): void {
  if (held || waiting.length === 0) return;
  // 先排下一則：這一則處理時出錯，後面的仍會送達
  setTimeout(flush);
  deliver(waiting.shift()!);
}

function release(): void {
  if (!held) return;
  held = false;
  // mouseup 之後才輪到 click、dblclick
  setTimeout(flush);
}

window.addEventListener('mousedown', (e) => {
  if (e.isTrusted && e.button === 0 && !onScrollbar(e)) held = true;
}, true);
window.addEventListener('mouseup', (e) => {
  if (e.button === 0) release();
}, true);
// 收不到 mouseup 的情況：拖放，或在視窗外放開
window.addEventListener('dragend', release, true);
window.addEventListener('blur', release);
window.addEventListener('mousemove', (e) => {
  if (!(e.buttons & 1)) release();
}, true);

window.addEventListener('message', (ev: MessageEvent<ToWebview>) => {
  if (held || waiting.length > 0) waiting.push(ev.data);
  else deliver(ev.data);
});

/** 接收 extension 的訊息，依送達順序處理 */
export function onMessage(fn: (m: ToWebview) => void): void {
  handlers.push(fn);
}
