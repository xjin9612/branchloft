// 翻譯完整性：程式中用到的 t()／plural() 字串都有繁中翻譯；package.json 的 %key% 在兩個 nls 檔都存在
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript/ast';
import { API } from 'typescript/sync';

const ROOT = process.cwd();

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** 單引號字串字面值 → 實際內容 */
const unquote = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));

test('t()／plural() 的字串都在 bundle.l10n.zh-tw.json', () => {
  const bundle = JSON.parse(readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.zh-tw.json'), 'utf8')) as Record<string, string>;
  const missing = new Set<string>();
  const slots = (s: string) => [...new Set(s.match(/\{\d+\}/g))].sort();
  const sameSlots = (key: string) => assert.deepEqual(slots(bundle[unquote(key)]), slots(key), key);
  let found = 0;
  // 單引號或雙引號的字串字面值；樣板字串（`…`）不能翻譯，另外檢查
  const str = String.raw`(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")`;
  const tCall = new RegExp(String.raw`\bt\(\s*${str}`, 'g');
  const pluralCall = new RegExp(String.raw`\bplural\([^,]+,\s*${str}\s*,\s*${str}`, 'g');
  const templateCall = /\b(?:t|plural)\(\s*(?:[^,()]+,\s*)?`/g;
  for (const file of sources(path.join(ROOT, 'src'))) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(tCall)) {
      found++;
      const key = m[1] ?? m[2];
      if (!(unquote(key) in bundle)) missing.add(`${path.relative(ROOT, file)}: ${key}`);
      else {
        sameSlots(key);
      }
    }
    for (const m of text.matchAll(pluralCall)) {
      for (const k of [m[1] ?? m[2], m[3] ?? m[4]]) {
        if (unquote(k) in bundle) sameSlots(k);
        else missing.add(`${path.relative(ROOT, file)}: ${k}`);
      }
    }
    for (const m of text.matchAll(templateCall)) missing.add(`${path.relative(ROOT, file)}: 樣板字串無法翻譯：${m[0]}`);
  }
  assert.ok(found > 300, `只找到 ${found} 個 t() 呼叫，比對規則可能失效`);
  assert.deepEqual([...missing], []);
});

const api = new API({ cwd: ROOT });
after(() => api.close());
const parse = (file: string) => api.createSourceFile(file, readFileSync(file, 'utf8')).sourceFile;
const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
};
const callee = (n: ts.Node) => (ts.isCallExpression(n) ? (ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText()) : '');
const isText = (n: ts.Node | undefined, ...values: string[]) => !!n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && values.includes(n.text);
/** 物件的屬性值；簡寫 { ok } 回傳 ok */
function prop(o: ts.Node | undefined, name: string): ts.Node | undefined {
  if (!o || !ts.isObjectLiteralExpression(o)) return undefined;
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && (p.name.getText() === name || isText(p.name, name))) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.getText() === name) return p.name;
  }
  return undefined;
}

/** 由內往外找 const／let 的初始值；參數與 import 回傳 undefined */
function declared(id: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node = id.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((p) => 'name' in p && p.name?.getText() === id.text)) return undefined;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope) && !ts.isCaseClause(scope)) continue;
    for (const st of scope.statements) {
      if (!ts.isVariableStatement(st)) continue;
      const d = st.declarationList.declarations.find((x) => x.name.getText() === id.text);
      if (d) return d.initializer;
    }
  }
  return undefined;
}

/** 傳給 t() 的運算式可能的字串；解析不出來時回傳 undefined */
function dynamicKeys(arg: ts.Node | undefined): string[] | undefined {
  if (!arg) return undefined;
  if (ts.isStringLiteral(arg)) return [arg.text];
  const texts = (list: readonly (ts.Node | undefined)[]) => {
    const found = list.flatMap((x) => (x && ts.isStringLiteral(x) ? [x.text] : []));
    return found.length && found.length === list.length ? found : undefined;
  };
  if (ts.isElementAccessExpression(arg) && ts.isIdentifier(arg.expression)) {
    const table = declared(arg.expression);
    return table && ts.isObjectLiteralExpression(table) ? texts(table.properties.map((x) => (ts.isPropertyAssignment(x) ? x.initializer : undefined))) : undefined;
  }
  // 項目.屬性：同一個檔案裡，每一項的這個屬性都是字串的常數陣列
  if (ts.isPropertyAccessExpression(arg)) {
    const found: string[] = [];
    walk(arg.getSourceFile(), (n) => {
      if (ts.isArrayLiteralExpression(n) && ts.isVariableDeclaration(n.parent)) found.push(...(texts(n.elements.map((x) => prop(x, arg.name.getText()))) ?? []));
    });
    return found.length ? found : undefined;
  }
  if (!ts.isIdentifier(arg)) return undefined;
  for (let scope: ts.Node = arg.parent; scope; scope = scope.parent) {
    // for (const x of ['a', 'b'] as const)
    if (ts.isForOfStatement(scope) && ts.isVariableDeclarationList(scope.initializer) && scope.initializer.declarations[0].name.getText() === arg.text) {
      const list = ts.isAsExpression(scope.expression) ? scope.expression.expression : scope.expression;
      return ts.isArrayLiteralExpression(list) ? texts(list.elements) : undefined;
    }
    // 函式的參數：每個呼叫處傳入的字串
    if (ts.isFunctionDeclaration(scope)) {
      const index = scope.parameters.findIndex((x) => x.name.getText() === arg.text);
      if (index < 0) continue;
      const name = scope.name?.getText();
      const passed: (ts.Node | undefined)[] = [];
      walk(scope.getSourceFile(), (n) => { if (callee(n) === name) passed.push((n as ts.CallExpression).arguments[index]); });
      return texts(passed);
    }
  }
  return undefined;
}

/** 運算式會顯示的翻譯鍵，包含條件式、樣板字串與變數 */
function shownKeys(expr: ts.Node | undefined): string[] {
  if (!expr) return [];
  if (ts.isCallExpression(expr)) {
    const name = callee(expr);
    // t(項目.label) 是清單的值，例如日期選項，不用 Title Case
    if (name === 't') return ts.isPropertyAccessExpression(expr.arguments[0]) ? [] : dynamicKeys(expr.arguments[0]) ?? [];
    if (name === 'plural') return expr.arguments.slice(1, 3).flatMap((k) => dynamicKeys(k) ?? []);
    // 對照表[…]()：表中每個函式的回傳值
    if (ts.isElementAccessExpression(expr.expression)) return shownKeys(expr.expression);
    return name === 'el' || name === 'span' ? expr.arguments.slice(1).flatMap((x) => [...shownKeys(prop(x, 'text')), ...shownKeys(x)]) : [];
  }
  if (ts.isArrowFunction(expr)) return shownKeys(expr.body);
  if (ts.isSpreadElement(expr)) return shownKeys(expr.expression);
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.flatMap(shownKeys);
  if (ts.isElementAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
    const table = declared(expr.expression);
    return table && ts.isObjectLiteralExpression(table) ? table.properties.flatMap((x) => (ts.isPropertyAssignment(x) ? shownKeys(x.initializer) : [])) : [];
  }
  if (ts.isIdentifier(expr)) return shownKeys(declared(expr));
  if (ts.isConditionalExpression(expr)) return [...shownKeys(expr.whenTrue), ...shownKeys(expr.whenFalse)];
  if (ts.isBinaryExpression(expr)) return [...shownKeys(expr.left), ...shownKeys(expr.right)];
  if (ts.isTemplateExpression(expr)) return expr.templateSpans.flatMap((x) => shownKeys(x.expression));
  if (ts.isParenthesizedExpression(expr)) return shownKeys(expr.expression);
  return [];
}

/** 顯示動作名稱或標題的運算式 */
function titleExpressions(n: ts.Node): (ts.Node | undefined)[] {
  if (ts.isObjectLiteralExpression(n)) {
    const menu = ['action', 'checked', 'command', 'disabled', 'submenu'].some((k) => n.properties.some((p) => 'name' in p && p.name?.getText() === k));
    return [menu ? prop(n, 'label') : undefined, prop(n, 'section'), prop(n, 'ok'), prop(n, 'openLabel')];
  }
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return /(?:button|filesTitle|box|check|status)\.(?:text|textContent|title|tooltip)$/i.test(n.left.getText()) ? [n.right] : [];
  }
  if (!ts.isCallExpression(n)) return [];
  const args = n.arguments;
  switch (callee(n)) {
    case 'iconButton': case 'refButton': case 'toggleButton': case 'toolbarButton': case 'section':
      return [args[1]];
    case 'open':
      return n.expression.getText() === 'this.open' ? [args[1]] : [];
    case 'showInputBox': case 'showOpenDialog': case 'showSaveDialog':
      return [prop(args[0], 'title')];
    case 'showQuickPick':
      return [prop(args[1], 'title')];
    case 'showInformationMessage': case 'showWarningMessage': case 'showErrorMessage':
      return args.slice(1);
    case 'el': {
      const title = /^['"`](?:push-header|push-files-title|settings-title)\b/.test(prop(args[1], 'className')?.getText() ?? '');
      const attrs = prop(args[1], 'attrs');
      if (isText(prop(attrs, 'role'), 'dialog')) return [prop(attrs, 'aria-label')];
      if (!isText(args[0], 'button') && !isText(prop(attrs, 'role'), 'button') && !title) return [];
      return [prop(args[1], 'text'), prop(args[1], 'title'), prop(attrs, 'title'), ...args.slice(2)];
    }
    default:
      return [];
  }
}

// VS Code 與 IntelliJ 的規範：四個字母以內的介系詞、冠詞與連接詞小寫，首尾的單字一律大寫。
const SMALL = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'nor', 'if', 'of', 'to', 'in', 'on', 'off', 'for', 'from', 'with', 'by', 'at', 'as', 'into', 'onto', 'over', 'per', 'up', 'via']);
function isTitleCase(label: string): boolean {
  // 括號裡是按鍵、選項或補充說明
  const words = label.replace(/\([^)]*\)/g, '').match(/\S*[A-Za-z\d]\S*/g) ?? [];
  return words.every((w, i) => w.split('-').every((part, j, parts) => {
    const word = part.replace(/[^A-Za-z]/g, '');
    const [at, last] = parts.length > 1 ? [j, parts.length - 1] : [i, words.length - 1];
    const middle = at > 0 && at < last && !part.endsWith('…');
    if (middle && SMALL.has(word.toLowerCase())) return word === word.toLowerCase();
    return !/^[a-z]/.test(part);
  }));
}

test('大小寫規則的判斷', () => {
  for (const s of ['Push All up to Here…', 'Add to .gitignore', 'New Branch from {0}…', 'Delete if Merged…', 'Prefer Local over Remote', 'Line-by-Line View', 'Sign-Off Commit', 'Show Diff (Enter)', 'Pull (uses your pull.rebase setting)', 'Group By', 'A New Branch']) assert.ok(isTitleCase(s), s);
  for (const s of ['View options', 'Sign-off Commit', 'Skip Git hooks (--no-verify)', 'show Diff', 'Group by', 'Clear {0} filter', 'Compare With Branch Or Tag…', 'Move To Changelist', 'Show In Log', 'Group By Directory', 'Cherry-pick']) assert.ok(!isTitleCase(s), s);
});

test('英文的按鈕、選單與標題使用 Title Case', () => {
  const labels = new Set<string>();
  for (const file of sources(path.join(ROOT, 'src'))) walk(parse(file), (n) => titleExpressions(n).flatMap(shownKeys).forEach((k) => labels.add(k)));
  // 分別經由變數、條件式、樣板字串、區段標題、確認按鈕、子元素與對照表顯示
  for (const k of ['Apply Change from the Left', 'Amend Commit and Push…', 'Copy File Name', 'Changed Files', 'Untracked Files', 'Merge Conflicts', 'Delete Anyway', 'Install WSL Extension', 'Export Here', 'Line by Line', 'Stop to Edit']) assert.ok(labels.has(k), `沒有檢查到 ${k}`);
  // 看起來像標題的文字都要檢查得到。新增一種顯示位置時，這裡會列出還沒涵蓋的文字。例外是名稱，不是動作或標題
  const names = ['Working Tree', 'HEAD (Current Branch)', 'Follow VS Code'];
  const bundle = JSON.parse(readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.zh-tw.json'), 'utf8')) as Record<string, string>;
  const capitalized = (k: string) => (k.match(/(?:^|[\s(-])[A-Z][a-z]/g) ?? []).length;
  assert.deepEqual(Object.keys(bundle).filter((k) => isTitleCase(k) && capitalized(k) > 1 && !labels.has(k) && !names.includes(k)), []);
  const nls = JSON.parse(readFileSync(path.join(ROOT, 'package.nls.json'), 'utf8')) as Record<string, string>;
  for (const [key, label] of Object.entries(nls)) if (/^(?:command|container|view|submenu)\./.test(key)) labels.add(label);
  // 以數量開頭的是狀態，例如按鈕上的「2 changes」；以句號結尾的是說明，例如按鈕停用的原因
  assert.deepEqual([...labels].filter((k) => !/^\{0\} |\.$/.test(k) && !isTitleCase(k)), []);
});

test('經由變數傳給 t() 的字串都有繁中翻譯', () => {
  const bundle = JSON.parse(readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.zh-tw.json'), 'utf8')) as Record<string, string>;
  const keys = new Set<string>();
  const unknown: string[] = [];
  for (const file of sources(path.join(ROOT, 'src'))) {
    walk(parse(file), (n) => {
      if (!ts.isCallExpression(n) || !ts.isIdentifier(n.expression) || n.expression.text !== 't') return;
      const arg = n.arguments[0];
      const found = dynamicKeys(arg);
      if (found) found.forEach((k) => keys.add(k));
      else if (!/(?:messages|i18n|webview\/l10n)\.ts$/.test(file.replace(/\\/g, '/'))) unknown.push(arg.getText());
    });
  }
  // 從型別決定的值要列在這裡：x.type 是 'local' | 'remote' | 'tag'
  assert.deepEqual(unknown, ['x.type']);
  for (const k of ['Last 7 days', 'Branch', 'Date', 'Push', 'local', 'remote', 'tag']) assert.ok(keys.has(k), `沒有檢查到 ${k}`);
  assert.deepEqual([...keys].filter((k) => !(k in bundle)), []);
});

test('翻譯檔沒有只差大小寫的重複寫法', () => {
  const bundle = JSON.parse(readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.zh-tw.json'), 'utf8')) as Record<string, string>;
  const groups = new Map<string, string[]>();
  for (const k of Object.keys(bundle)) groups.set(k.toLowerCase(), [...(groups.get(k.toLowerCase()) ?? []), k]);
  // 兩種寫法各有用途：按鈕與連結、按鈕與核取方塊、標題與行內標示
  assert.deepEqual([...groups.values()].filter((g) => g.length > 1).map((g) => g.sort()).sort(), [
    ['Import Patches…', 'Import patches…'], ['Local', 'local'], ['Nothing to push', 'nothing to push'], ['Pop Stash', 'Pop stash'],
    ['Remote', 'remote'], ['Resolve Conflicts…', 'Resolve conflicts…'], ['Stash Changes…', 'Stash changes…'], ['Untracked', 'untracked'],
  ]);
});

test('Git 與擱置的操作提示須使用翻譯鍵', () => {
  for (const file of ['git/repository.ts', 'shelf.ts']) {
    const source = readFileSync(path.join(ROOT, 'src', file), 'utf8');
    assert.deepEqual(source.match(/(?:new (?:GitError|Error)\(|(?:error|message):\s*)['"`][^\n]+/g) ?? [], [], file);
  }
});

test('package.json 的 %key% 在 package.nls.json 與 package.nls.zh-tw.json 都有', () => {
  const pkg = readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const keys = [...pkg.matchAll(/"%([^"%]+)%"/g)].map((m) => m[1]);
  for (const f of ['package.nls.json', 'package.nls.zh-tw.json']) {
    const nls = JSON.parse(readFileSync(path.join(ROOT, f), 'utf8')) as Record<string, string>;
    assert.deepEqual(
      keys.filter((k) => !(k in nls)),
      [],
      f,
    );
  }
});

test('打包設定包含所有 webview bundle', () => {
  const ignore = readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8');
  const build = readFileSync(path.join(ROOT, 'esbuild.mjs'), 'utf8');
  const outputs = [...build.matchAll(/outfile:\s*'dist\/([^']+\.js)'/g)].map((m) => m[1]);
  assert.ok(outputs.length >= 4, `outfile 數量：${outputs.length}`);
  assert.match(ignore, /!dist\/\*\.js/);
});
