type BundleProvider = () => Record<string, string> | undefined;

let currentBundle: BundleProvider = () => undefined;

/** Git 操作也可在沒有 VS Code 的環境執行，未提供翻譯時使用英文。 */
export function setBundleProvider(provider: BundleProvider): void {
  currentBundle = provider;
}

/** 與 vscode.l10n.t 相同用法：t('Deleted branch {0}', name) */
export function t(message: string, ...args: (string | number | boolean)[]): string {
  const bundle = currentBundle();
  const s = bundle?.[message] ?? message;
  return args.length === 0 ? s : s.replace(/\{(\d+)\}/g, (m, i: string) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));
}
