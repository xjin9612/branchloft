// 小工具（不依賴 vscode）

/** 以最多 limit 個並行執行 fn，結果順序與輸入相同 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export interface WslLocation {
  distro: string;
  /** 發行版內的絕對路徑 */
  path: string;
}

/** 從 Windows 開啟的 WSL 路徑（\\wsl.localhost\<發行版>\… 或 \\wsl$\<發行版>\…）；其他路徑回傳 undefined */
export function parseWslUnc(p: string): WslLocation | undefined {
  const m = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(.*)$/i.exec(p);
  return m ? { distro: m[1], path: m[2].replace(/\\/g, '/') || '/' } : undefined;
}
