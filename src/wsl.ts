// 從 Windows 直接開啟 WSL 的資料夾時，提示改用 VS Code 的 WSL 擴充功能開啟。
// Windows 的 Git 對這種路徑會以 dubious ownership 拒絕讀取，加進 safe.directory 之後也很慢。
import * as vscode from 'vscode';
import { t } from './i18n';
import { parseWslUnc, type WslLocation } from './util';

const WSL_EXTENSION = 'ms-vscode-remote.remote-wsl';
const DISMISSED_KEY = 'wslPromptDismissed';

/** 工作區中第一個從 Windows 開啟的 WSL 資料夾 */
export function wslFolder(): WslLocation | undefined {
  for (const f of vscode.workspace.workspaceFolders ?? []) {
    const loc = parseWslUnc(f.uri.fsPath);
    if (loc) return loc;
  }
  return undefined;
}

/** 可以整個改到 WSL 開啟的目標：工作區檔案或唯一的資料夾。多個資料夾且沒有存成檔案時，無法一次搬過去 */
function reopenTarget(): WslLocation | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const uri = vscode.workspace.workspaceFile ?? (folders.length === 1 ? folders[0].uri : undefined);
  return uri && parseWslUnc(uri.fsPath);
}

let prompting = false;

/** 提示改用 WSL 開啟；已有提示時不重複跳出 */
export async function suggestWsl(context: vscode.ExtensionContext): Promise<void> {
  if (prompting) return;
  prompting = true;
  try {
    await prompt(context);
  } catch (e) {
    void vscode.window.showErrorMessage(t('Could not switch to WSL: {0}', e instanceof Error ? e.message : String(e)));
  } finally {
    prompting = false;
  }
}

async function prompt(context: vscode.ExtensionContext): Promise<void> {
  const folder = wslFolder();
  if (!folder || context.workspaceState.get<boolean>(DISMISSED_KEY)) return;
  const target = reopenTarget();
  const install = t('Install WSL Extension');
  const reopen = t('Reopen in WSL');
  const dismiss = t("Don't Show Again");
  const installed = vscode.extensions.getExtension(WSL_EXTENSION) !== undefined;
  const actions = [...(!installed ? [install] : target ? [reopen] : []), dismiss];
  const pick = await vscode.window.showWarningMessage(
    t('This folder is in WSL ({0}) but was opened from Windows, where Git refuses to read it or is very slow. Open it with the VS Code WSL extension instead.', folder.distro),
    ...actions,
  );
  if (pick === install) {
    await vscode.commands.executeCommand('workbench.extensions.search', `@id:${WSL_EXTENSION}`);
  } else if (pick === reopen && target) {
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.from({ scheme: 'vscode-remote', authority: `wsl+${target.distro}`, path: target.path }), { forceReuseWindow: true });
  } else if (pick === dismiss) {
    await context.workspaceState.update(DISMISSED_KEY, true);
  }
}
