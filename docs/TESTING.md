# 測試

測試分四層：

| 層 | 指令 | 範圍 |
|---|---|---|
| 單元與整合測試 | `npm test` | git 解析、graph、多 repo 合併、提交與 rebase 的 git 操作、三方合併演算法、翻譯是否齊全、打包設定 |
| UI 端對端測試 | `npm run test:ui` | 真實的 webview 與真實 git，在 Chromium 中點擊操作；VS Code API 為模擬。約 1.5 分鐘 |
| 真實 VS Code 測試 | `npm run test:vscode` | 下載真實的 VS Code 執行擴充功能：原生 diff、指令、檔案監看、與內建 Git 的整合。webview 內部看不到，由上一層負責 |
| 手動測試 | 本文件下方的清單 | 只有人眼才判斷得了的部分：主題顏色、按鈕位置、拖曳分頁、重新載入後保留、真實的遠端與大型 repo |

CI（GitHub Actions）在 Windows 與 Linux 上跑前三層；真實 VS Code 測試在 Linux 上另外以最低支援版本 1.90.0 跑一次。

### 工作區與暫存區的回歸測試

- `test/indexLock.test.ts` 驗證短暫鎖定後讀到最新的暫存區、替換索引與清理鎖定檔。查詢 `index.lock` 遇到 `EPERM`、`EACCES` 或 `EBUSY` 時，重試次數與間隔須和寫入索引相同。擱置與儲藏須等待鎖定解除，不能重複執行 `git stash`。
- 一般提交與 Amend 遇到持續鎖定須停止。`test/ui/commit.test.js` 核對提交訊息與勾選不變。確認沒有其他 Git 程式執行後，才可手動刪除殘留的鎖定檔。權限不足時不得提示刪除。提交後才鎖定須說明如何處理反向差異。
- `test/commit.test.ts` 核對所選內容與上次提交相同時的提示。`pre-commit` 沒有輸出且結束碼為 1 時須保留 Git 的錯誤。兩者都須保留暫存區和工作區。
- 即使 Git 設定隱藏子模組差異，提交、版本間比較、擱置清單與匯出 patch 仍須辨認子模組版本變更。上層資料夾換成檔案時，須提示一併勾選子模組的刪除。
- 子模組內只有未追蹤檔或修改檔時，工作區查詢須遵循 Git 的忽略設定。預設只有未追蹤檔時，變更清單會列出子模組，與工作區比較及硬重設警告則排除它。
- `test/commit.test.ts` 核對兩種擱置模式。子模組新增、刪除、改名或與檔案、目錄互換時，選到該路徑、上下層或 `.gitmodules` 的任何段落都須在移動檔案前拒絕。檢查跨 repo、`ignore=all`、取消暫存及直接刪除子模組資料夾。
- 只有版本不同時，須略過子模組並提示。分別核對索引和工作區的版本。只選子模組須拒絕。一般檔及單獨修改的設定須可往返。
- 未追蹤的巢狀 repo（含尚無提交者）和 worktree 須略過並提示。檢查兩份 `.gitmodules` 各自登記的情況，以及取回時巢狀 repo 受忽略規則影響的情況。
- 舊擱置或匯入的 patch 須保留子模組及受阻路徑。有結構變更時也保留 `.gitmodules`。一般檔須可取回。`test/ui/workingTree.test.js` 核對預選與全選都略過停用的項目。
- 反向套用須留下配對設定。採用衝突的一側時，實際版本不符就保留衝突。
- 捨棄子模組變更須還原上層 repo 的暫存版本，涵蓋新增、刪除、改名和版本變更。即使開啟 `submodule.recurse` 也要保留子模組內的修改。只有提交版本仍不同時才提示手動切換。中途失敗須列出已完成的路徑。
- 逐段提交須能分開選取相隔很遠的修改，即使設定了 `diff.interHunkContext`。切換 `diff.suppressBlankEmpty` 時，含空行的選取仍須有效。
- `test/repository.test.ts` 驗證 `log.showSignature` 的驗簽輸出不影響詳情、搜尋與 Amend 訊息。啟用 `log.follow` 時，路徑篩選仍只列出指定路徑的提交。
- 取回中斷後，若只還原部分子檔，重試的 patch 須排除已套用的刪除。`test/shelfgroup.test.ts` 涵蓋改選、只移除上層及超過 200 個子檔。
- `test/shelf.test.ts` 驗證兩種擱置模式都保留未選的 `git add -N`，包含取消追蹤後再標記的檔案。選到該檔、儲藏或套用儲藏時，須先提示處理方式。整筆取回遇到衝突時，索引須保留三方版本。
- `diff.orderFile` 指向的檔案不存在時，擱置、儲藏與三種套用仍須成功。設定 `apply.ignoreWhitespace=change` 時，擱置也不得移除選取後新增的空白。
- `test/shelf.test.ts` 在等待索引鎖與建立擱置後修改重複段落。兩個時點都須保留新內容與未選段落，並撤銷其他 repo 已完成的擱置。另核對行號位移、多段選取、混合換行、非 UTF-8 與檔尾沒有換行。
- 部分擱置須一併移除 Git 記錄的執行權限變更。測試兩個方向、選取後另改權限、第二個檔案失敗與跨 repo 撤銷。Windows 不測 POSIX 執行位元。
- 部分擱置換檔遇到 `EPERM`、`EACCES` 或 `EBUSY` 時，重試次數與間隔須和替換索引相同。每次重試前都要再核對原檔。原檔變動或重試用盡時，保留最新內容並清理暫存檔與擱置。
- `test/l10n.test.ts` 核對翻譯鍵與參數。跨 repo 擱置與儲藏分頁須以繁中顯示路徑和處理方式。Git 的錯誤輸出須保留原文。
- `test/ui/conflicts.test.js` 核對合併結果欄、行號與套用後的檔案。全選刪除後為零行，按 Enter 留一行空行。此時按 Backspace 或 Delete 可刪除該行。文字框只有一個換行時為兩行空行。
- 在衝突區段或兩個衝突之間刪字再輸入，須保留相鄰空行。測試涵蓋行首、行尾、貼上多行、全選取代和中文組字。取消組字、復原與重做須保留零行與一行空行的區別。另核對游標、LF、CRLF 與檔尾換行。
- `test/workingTree.test.ts` 涵蓋檔案與資料夾互換。捨棄前須保護未選取的上層與下層暫存檔案。擱置時驗證只存在暫存區的子檔案、`stash.lock` 阻擋後重試，以及工作區只還原一部分時擱置中的暫存版本。
- 同一組測試涵蓋逐段提交的增刪行與相鄰修改，以及合併時的編碼和換行。換行測試包含 LF、CRLF、混合換行、`core.autocrlf` 和 `.gitattributes`。
- `test/shelf.test.ts` 驗證查詢 stash 或重建擱置失敗時的還原。無論刪除是否已暫存，索引與工作區都須保持原狀，排除故障後能直接重試。若外部程式重建同名檔案，須保留新檔與擱置並回報錯誤。查詢失敗且無法還原時，通知須指出 stash 訊息。
- `test/shelfgroup.test.ts` 驗證跨 repo 擱置。若上層檔案仍在暫存區，單選子檔案時須中止並還原先前的 repo。若暫存新增或改名的目的檔換成資料夾，同時選取該檔和子檔時須在移動前中止。一般擱置與保留工作區都須保留原暫存內容。
- 同一組測試以 Git 鎖定檔模擬取回中斷。重試時核對已追蹤、未追蹤及只存在暫存區的版本。捨棄後再取回仍須還原內容。
- 資料夾換成檔案時，只選被刪除的子檔須在第一個 repo 移動前中止。提示須列出上層檔案，即使 Git 忽略該檔也一樣。兩項一起擱置時，`test/ui/commit.test.js` 驗證取回對話框預選兩項。`test/shelfgroup.test.ts` 核對全部取回後的索引與工作區。若資料夾另有檔案，即使允許覆寫也須中止。
- 取回時若上層檔案與子檔刪除同在追蹤樹，對話框須列出漏選的路徑。跨 repo 取回須在套用前中止。直接移除擱置項目也不可改動未選版本。子檔改名移出時，預選與取回都須計入移出的來源。
- `git rm --cached` 後須一起勾選刪除和同名新檔。兩種擱置模式都須能一次還原暫存區與工作區。舊擱置仍可分開取回。一起取回時須保護後來建立的檔案。
- 清理擱置失敗後，改選其他檔案再回來，仍須保留各檔案的取回進度。重試時只標示仍未解決的擱置衝突。手動解決後須保留編輯結果。
- 衝突檔案的工作區和暫存區都回到 HEAD 時，須能重新取回。若任一處仍有手動修改，須提示先提交或捨棄，或直接刪除擱置。
- 暫存新增或改名的目的檔被上層檔案擋住時，須指出兩個路徑。若上層檔案已刪除或改名移出，擱置已暫存子檔須一併選取上層那筆變更。兩種模式都須在第一個 repo 移動檔案前檢查。
- `test/workingTree.test.ts` 和 `test/ui/conflicts.test.js` 驗證上層是檔案或連結時，只能採用刪除子檔的一側。符號連結無法合併時，各入口都須提示可採用其中一側。連結目標須保持原樣。

### 發佈前檢查

`test/release.test.ts` 核對 CI 與發佈的執行環境、Node 版本檔與逾時設定，並用假資料驗證發佈條件。標籤指向的提交須在 `main` 的同一次推送 CI 通過 Ubuntu 與 Windows 測試。漏跑、失敗、尚未結束或無法查詢時，發佈須在打包前停止。三個發佈工作須使用同一個 `.vsix`。只有發佈到商店的工作能取得 OIDC，而且要經過 `marketplace` 環境核准。測試不呼叫 GitHub API，也不發佈。

## 執行 UI 測試

```
npm run test:ui
```

執行前會先跑 `pretest:ui`（`playwright install chromium`）：第一次下載 Chromium（約 150 MB），之後已安裝就直接略過。

每個測試檔會在系統暫存資料夾建立一份新的 playground，不會動到手動測試用的範例 repo。失敗時訊息會指出哪一個步驟、預期與實際的內容；等待逾時還會附上診斷：各 repo 的 `git status`、錯誤與警告通知、Git 主控台最後幾行、當下開著的選單與確認框。回報失敗時請連同這段一起貼上。

### UI 測試涵蓋的項目（不需手動再測）

| 檔案 | 內容 |
|---|---|
| `test/ui/log.test.js` | 開啟時的載入進度；前往 HEAD；鍵盤移動選取、`Ctrl+C`、`Ctrl+F`、`Esc`；webview 已處理的按鍵不轉給 VS Code；彈出框放不下時只捲清單、從按鈕展開的選單不蓋住按鈕；焦點離開 webview 時選單關閉；鍵盤開啟與操作右鍵選單；狀態字母；沒有結果時清除篩選；多 repo 合併顯示與標籤；文字、hash、regex 篩選；User（`me`）、Branch 串接選單、Date、Paths（Ctrl+點選；Select… 對話框的鍵盤展開與勾選）篩選；HEAD 不在篩選中的提示；repo 名稱欄；選取 commit 的檔案與詳情；變更檔案樹的 `Ctrl+C`（檔名、資料夾路徑、repo 名稱）、`F4` 開檔（失去焦點後不作用）、`Alt+F1` Select In（三個選項、已刪除的檔案只提示）、右鍵選單（顯示差異、開啟檔案、開啟儲存庫版本、Select In、顯示 Git 歷史、複製檔名與路徑）；diff 的檔案清單；圖片 diff 中不存在的一側；issue 連結；多選合併變更、`Ctrl+C` 與右鍵複製全部選取的 hash；右鍵選單；Log 分頁；欄寬拖曳與隱藏欄位；依日期排序；前往雜湊、分支或標籤（含記錄載入中前往）；還原選取的變更 |
| `test/ui/branches.test.js` | 確認框的焦點、`Tab`、`Esc`；Branches 樹與資料夾、同名分支合併；搜尋；新增分支（名稱驗證）；刪除已合併／未合併（確認框）；重新命名；右鍵選單與停用項目；我的最愛、`branchloft.defaultFavoriteBranches` 設定；雙擊遠端分支（失敗與成功）；合併衝突、進行中列、中止確認 |
| `test/ui/sync.test.js` | Git 主控台記錄指令與失敗原因；Push 分頁（目標、commit、警告；預設看全部 commit 合併後的檔案、Ctrl 多選、點 repo 列、檔案分組並記住）；從檔案開 diff（開在旁邊、可切換檔案）；推送成功與被拒；Pull；Force Push 確認；新分支 New 與改名後設定 upstream；Push 到這裡為止；Fetch |
| `test/ui/workingTree.test.js` | 單一 repo 讀取失敗時保留該 repo 的選取，其他 repo 繼續更新。涵蓋恢復後再次失敗、Amend 延遲回應、提交草稿、同名檔案、取回擱置、衝突版本與 diff 導覽。 |
| `test/ui/commit.test.js` | 第一次載入的進度；空白鍵勾選、`Ctrl+Enter` 提交；按住滑鼠時收到更新仍能點擊與雙擊，放開後才更新清單；提交視窗的清單與預設勾選；分組（模組、平鋪）；diff 內切換兩個 repo 的變更、檔案清單的分組；逐段提交保留其他暫存修改；跨 repo 提交；Amend（只改訊息）；捨棄變更；加入 .gitignore；Changelist；儲藏分頁（分組、未追蹤、diff、刪除後即時更新）；儲藏變更；擱置（跨 repo 一筆、保留工作目錄、只擱置選取的段落、不帶走使用者暫存的檔案）；擱置分頁（清單、檔案依 repo 分組、diff、改名、多選刪除）；取回對話框（預先勾選、取回部分檔案、從擱置移除或保留、changelist、已存在的檔案勾選才覆蓋、暫存的版本放不回去時保留並提示、Esc）；取回有衝突時打開衝突清單並標示擱置名稱；多筆依序取回（取消、衝突時停下並提示；期間手動取回另一筆）；匯出 patch（各 repo 一個檔）與匯入（能套用到多個 repo 時由使用者選擇、套不上時請使用者選並顯示錯誤） |
| `test/ui/rebase.test.js` | 滑鼠拖曳調整順序；reword（保留 `#` 開頭的行）、squash、調整順序、drop、自動儲藏；edit 停下後「繼續」；分支變動時拒絕；detached HEAD 拒絕 |
| `test/ui/conflicts.test.js` | 合併後 Log 操作列的衝突數與「解決衝突…」；提交視窗衝突群組的種類說明、「解決…」連結、右鍵選單（標記已解決時的衝突標記確認、採用他們的刪除檔案）；衝突清單分頁（我的／他們的狀態、採用我的、全部解決後「繼續合併」）；三方合併分頁（不衝突的變更、整段 ≫ ✕、逐行、手動編輯後 ≫ 蓋掉、復原與重做、套用）；cherry-pick 衝突 |
| `test/ui/collapse.test.js` | 長線性分支折疊：全部收合（頭尾保留、中間收成「⋯ 3 commits」）；點收合列展開並選取；右鍵收合／展開、Enter 展開、右欄說明；點分支線收合；全部展開；文字篩選時停用 |
| `test/ui/sidebar.test.js` | Branch、Paths 選單的搜尋（類型標示、Enter 套用、Paths 不關閉選單、Esc 先清除）；顯示全部儲存庫；側邊欄 Branches：Log 收起自己的 Branches 欄、點分支篩選、Log 篩選反映到側邊欄、右鍵在新分頁顯示、選項同步、隱藏後 Log 的 Branches 欄回來、隱藏期間不同步且再顯示時補送 |
| `test/ui/misc.test.js` | 繁中介面與即時切換語言；面板內設定框（焦點離開 webview 才關閉、下拉選單展開時不關閉）；顯示 Git 歷史；與分支或標籤比較；取消儲藏分頁（以新分支取消儲藏、有衝突時提示並開啟衝突清單）；沒有變更時的儲藏提示；切換 Git Blame；開啟設定；Fetch 指令；打包結果不含動態 `import()`（VS Code 1.90 不支援） |
| `test/ui/wsl.test.js` | 從 Windows 開啟 WSL 資料夾的提示：安裝 WSL 擴充功能、改到 WSL 開啟、多個資料夾、不再顯示 |

## 執行真實 VS Code 測試

```
npm run test:vscode
```

- 第一次會下載 VS Code（解壓後約 350 MB，存在專案的 `.vscode-test/`，之後沿用）。
- 測試期間會開出一個 VS Code 視窗，跑完自動關閉；請不要操作它。
- 使用全新的使用者設定與暫存的 playground，不會動到你自己的 VS Code 設定與手動測試用的範例 repo。
- `VSCODE_VERSION=1.90.0` 指定版本（預設 stable）；`BRANCHLOFT_GREP=diff` 只跑名稱含這段文字的測試（同一檔內的測試有先後依賴，只跑其中一項可能失敗，建議以整個檔案的主題篩選）。PowerShell 寫法：`$env:BRANCHLOFT_GREP="diff"; npm run test:vscode`。
- 等待逾時會附上診斷：各 repo 的 `git status`、使用中的分頁、記錄的篩選、最近的 git 指令。

webview 內部的狀態（篩選、提交視窗的清單）測試讀不到，擴充功能啟用時會回傳一組只給測試用的介面（`src/testApi.ts`），一般使用不會用到。

### 真實 VS Code 測試涵蓋的項目（不需手動再測）

| 檔案 | 內容 |
|---|---|
| `test/vscode/suite/activation.test.ts` | 指令都已註冊；`Alt+9`、`Alt+0` 的指令打開記錄與提交視窗；「Git 歷程」的側邊欄 Branches 收到分支資料並打開記錄；偵測 repo（含巢狀、排除一般資料夾） |
| `test/vscode/suite/diff.test.ts` | 從記錄開 diff：新增的左邊空、刪除的右邊空、中文檔名內容正確、標題的「1/2」；← → 切換檔案；提交視窗的 diff 右邊是可編輯的實際檔案、可用 ← → 與檔案清單切換；圖片 diff 的切換 |
| `test/vscode/suite/commands.test.ts` | 顯示 Git 歷史（切 repo 並篩選路徑）；切換 Git Blame（1.96 以前只提示）；顯示 Git 主控台；最佳化儲存庫 |
| `test/vscode/suite/watch.test.ts` | 在 VS Code 外面建立分支、commit，記錄自動更新；存檔後提交視窗出現檔案、還原後消失；外部 stash 後提交視窗更新 |
| `test/vscode/suite/repos.test.ts` | 只顯示部分儲存庫時，記錄的 repo 篩選跟著改變 |
| `test/vscode/suite/merge.test.ts` | 合併衝突的種類；「在 VS Code 合併編輯器開啟」打開內建合併編輯器；採用一邊後繼續合併 |

## 大型 repo 效能量測

```
npm run bench:vscode
```

- 先在系統暫存資料夾用 `scripts/make-large-repo.mjs` 產生 10 萬筆 commit 的 repo（約 15 秒；固定亂數種子，每次內容相同，作者與訊息都是虛構的），再開真實 VS Code 量測。`BRANCHLOFT_BENCH_COMMITS=200000` 可改 commit 數。
- 量測 Log 各種篩選的載入時間：無篩選、文字、作者、單一檔案、資料夾、hash、單一分支。時間從 extension 收到 webview 的載入請求起算，「首屏」是第一批送出、「全部載入」是全部送完；每項 3 次取中位數。
- 先量沒有 commit-graph 的情況，再執行 `git commit-graph write --reachable --changed-paths` 後重量一次，比較差異。
- 結果印在終端機，並寫入 `out/bench/results.md` 與 `results.json`。
- 數字會隨電腦而不同，不放進 CI；改動 Log 載入相關的程式時，前後各跑一次比較。

產生大型 repo 也可以單獨用，見下方「範例 repo」。

---

# 手動測試清單

安裝或更新 `.vsix` 後先執行「開發人員: 重新載入視窗」。寫入類操作請用 playground，不要在正式的 repo 上測。

## 範例 repo

手動測試用的範例 repo 都放在專案旁邊的 `branchloft-test` 資料夾（與專案資料夾同一層），不會散在上一層：

```
<上一層>/
  branchloft/          ← 專案
  branchloft-test/
    playground/                  ← 手動測試清單用，用 VS Code 開這個
    playground-remotes/          ← playground 的遠端與模擬的另一台電腦，不要用 VS Code 開
    large-repo/                  ← 大型 repo（效能、長線性分支折疊）
    shelf/                       ← 擱置的手動測試（api、web 兩個 repo 與 patches 資料夾）
```

在專案資料夾執行：

```
node scripts/make-playground.mjs                       # 建立 playground
node scripts/make-playground.mjs --force               # 測完想重來：刪除後重建
node scripts/make-playground.mjs remote-push web-app   # 模擬別人推了一筆新 commit
node scripts/make-large-repo.mjs 3000                  # 3000 筆 commit 的 large-repo（看長線性分支折疊；約 1 秒）
node scripts/make-large-repo.mjs --force               # 10 萬筆（看大型 repo 的效能；約 15 秒）
node scripts/make-shelf-fixture.mjs init               # 擱置的手動測試 repo（之後每個情境一個指令，見第 7 節）
```

`large-repo` 的 main 每 100 筆會合併一條 5 筆的 feature 分支：👁 →「Collapse Linear Branches」後往下捲約 90 列，可以看到第一個「⋯ 3 commits」。10 萬筆時可以試「Branchloft: 最佳化儲存庫」前後，以單一檔案（例如 `src/mod07/file03.ts`）路徑篩選的速度差異。

用 VS Code 開啟 `playground` 資料夾（不是 `playground-remotes`）。內容：
- `api-server`：main 領先遠端 2 筆；`feature/rate-limit` 尚未推送；`experiment/cache` 未合併；tag `v1.0.0`、`v1.1.0`；有 rename、刪除、中文檔名（`docs/中文說明.md`）
- `api-server` 未提交的變更：`src/config.ts` 兩段修改、刪除 `config/db.yml`、未追蹤 `src/todo.ts`、已忽略 `node_modules/`、模組 `packages/sdk`（一般資料夾，提交視窗依模組分組時自成一組）內的修改
- `api-server/libs/shared`：巢狀 repo
- `web-app`：main 落後遠端 1 筆；2 個 stash；`src/pages/Login.tsx` 有未提交的修改；合併 `conflict/theme` 會產生兩個衝突：`src/theme.ts` 兩邊都改了第 2～3 行（另有兩處只有一邊改、不衝突），`src/legacy.ts` 我這邊修改、他們刪除
- `notes`：一般資料夾，不是 repo
- 作者 Alice／Bob／Carol／Dave；「我」是 Alice

## 怎麼看這份清單

每一項都寫成「**做**：操作步驟 → **應該看到**：結果」。照做，結果相符就打勾；不相符就截圖回報，並註明是哪一節、哪一項。

- 名稱以畫面上的文字為準。面板內的文字依 `branchloft.language` 設定，可能是英文或中文，下面兩種都會寫出來。
- VS Code 自己的選單（右鍵、指令面板）跟著 VS Code 的顯示語言，下面以中文為準。
- 「Git 記錄面板」指底部面板的 Git 分頁，左邊是 Branches 樹、中間是 commit 清單、右邊是檔案與詳情。
- 「提交視窗」指左側活動列「提交」圖示打開的側邊欄。
- 「側邊欄 Branches」指左側活動列「Git 歷程」圖示打開的側邊欄。

## 1. 版面與主題

- [ ] **版面會被記住**
  - **做**：
    1. 拖曳 Git 記錄面板裡三欄之間的分隔線，改變寬度。
    2. 按 Branches 樹左上的「‹」收合左欄。
    3. 拖曳 Author、Date 欄位標題的左緣，改變欄寬。
    4. 在 Branches 樹把 `feature/rate-limit` 加上星號。
    5. 執行「開發人員: 重新載入視窗」。
  - **應該看到**：重新載入後，寬度、收合、欄寬、星號都和重新載入前一樣。
- [ ] **設定框與語言**
  - **做**：點 Git 記錄面板標題列（面板右上角那排圖示）的齒輪，把語言改成另一種；再點提交視窗標題列的齒輪。
  - **應該看到**：
    - 面板右上角彈出設定框。
    - 改語言後面板立刻換成新語言，設定框自動再打開。
    - 提交視窗標題列的齒輪在提交視窗內打開內容相同的設定框。
    - 面板內另外兩個齒輪不是設定框：Branches 工具列的齒輪是分組選項，提交視窗 Commit 按鈕列右邊的齒輪是提交選項（Amend、Sign-off…）。
- [ ] **主題**
  - **做**：按 `Ctrl+K` `Ctrl+T`，依序切換淺色、深色、高對比主題。每換一次，在 Branches 樹的 `experiment/cache` 上按右鍵 → Delete（刪除），出現確認框後按取消。
  - **應該看到**：
    - 每種主題下，文字、選取列、標籤都看得清楚。
    - 確認框裡，紅色的刪除按鈕在左、取消在右（Windows 的順序）。

## 2. 按鈕位置與選單

- [ ] **活動列的兩個圖示**
  - **做**：
    1. 點活動列的「提交」圖示。
    2. 點活動列的「Git 歷程」圖示。
    3. 點活動列的「檔案總管」。
  - **應該看到**：
    1. 側邊欄只有提交視窗；底部面板不會自動打開。
    2. 側邊欄顯示 Branches 樹（工具列在上方），底部同時打開 Git 記錄，焦點留在側邊欄；記錄左邊沒有 Branches 欄，也沒有「›」展開條；👁 選單的「Show Branches」是灰的。
    3. Git 記錄左邊的 Branches 欄回來了。
- [ ] **diff 標題列的按鈕**
  - **做**：在 Git 記錄面板點 `docs: API reference for orders`（api-server），在右欄雙擊 `中文說明.md`。
  - **應該看到**：標題列依序有 ←、檔案清單、→ 三個按鈕，緊接在 VS Code 自己的 ↑↓ 後面。
- [ ] **檔案總管右鍵選單**
  - **做**：在檔案總管對 `api-server/src` 按右鍵 → Branchloft。
  - **應該看到**：子選單有「顯示 Git 歷史」「與分支或標籤比較…」「儲藏變更…」「取消儲藏…」四項。
- [ ] **編輯器分頁可移動**
  - **做**：按 Git 記錄工具列的 Push（↑ 圖示），把開出來的「Push Commits」分頁拖到旁邊的編輯器群組；再對分頁按右鍵 →「移到新視窗」。
  - **應該看到**：分頁可以拖動，也能變成獨立視窗，內容正常。

## 3. 合併衝突的畫面

先製造衝突：在 Git 記錄面板左側的 Branches 樹，展開 Local → `conflict`，在 `theme` 上按右鍵 →「Merge 'conflict/theme' into Current」（中文介面為「將 'conflict/theme' 合併到目前的分支」）；若要求選 repo，選 web-app。右下角跳出通知後按「Resolve Conflicts…／解決衝突…」，在衝突分頁雙擊 `theme.ts`。

- [ ] **三方合併的畫面**
  - **做**：捲動畫面，並用 `Ctrl+K` `Ctrl+T` 切換淺色、深色、高對比主題。
  - **應該看到**：左中右三欄一起捲動；每種主題下，紅色（衝突）與藍色（不衝突的變更）都看得清楚。

測完要重來：`node scripts/make-playground.mjs --force`。

## 4. 真實環境

- [ ] **自己的 repo**
  - **做**：用 VS Code 開一個你自己的 GitHub 或 GitLab repo（SSH 遠端），各做一次 Fetch、Pull、Push。在記錄裡找一筆訊息含 `#數字` 的 commit，點那個連結。
  - **應該看到**：
    - Fetch、Pull、Push 都成功，「輸出」的 Branchloft 頻道有對應的指令。
    - `#數字` 的連結打開該 repo 的 issue 頁。
- [ ] **大型 repo**
  - **做**：開一個有數萬筆 commit 的 repo，例如 clone 一個大型開源專案。開啟 Git 記錄，快速捲到底，再用文字篩選搜尋。
  - **應該看到**：
    - 開啟到出現第一批 commit 不超過幾秒，捲動不卡頓，篩選結果幾秒內出現。
    - 請記下大約花了幾秒。
- [ ] **受限模式（不受信任的工作區）**
  - **做**：
    1. 打包並安裝 VSIX（`npm run package`，再從延伸模組檢視的「⋯」→「從 VSIX 安裝…」）。
    2. 執行「工作區: 管理工作區信任」，按「不信任」（或開一個從未信任過的資料夾）。
    3. 在延伸模組檢視點 Branchloft；再點狀態列左下的「受限模式」。
  - **應該看到**：
    - 延伸模組頁顯示因工作區不受信任而停用；活動列沒有「提交」「Git 歷程」圖示，狀態列沒有「Git Log」按鈕。
    - 受限模式頁的延伸模組清單裡，Branchloft 附有說明「會在工作區的儲存庫執行 git…因此需要信任此工作區」（中文介面）或英文版說明。
    - 改回「信任」後 Branchloft 啟用（VS Code 若要求重新載入視窗就照做），Log 正常載入。

## 5. 變更檔案樹的 Select In（Alt+F1）

- [ ] **三個去處都真的打開**
  - **做**：在 Git 記錄點一筆 commit，右欄選一個還存在的檔案，按 `Alt+F1`，依序試三個選項。
  - **應該看到**：
    - 「在檔案總管檢視中顯示」：側邊欄切到檔案總管，展開並選取該檔案。
    - 「在 Windows 檔案總管中顯示」（macOS 為 Finder、Linux 為開啟所在資料夾）：系統的檔案管理員打開並選取該檔案。透過 WSL 開啟的專案也要試，SSH／容器遠端時這一項不出現。
    - 「在整合式終端機中開啟」：開一個終端機，目前目錄是該檔案所在的資料夾。
    - 在編輯器中按 `Alt+F1` 仍是 VS Code 原本的協助工具說明（不被搶走）。

## 6. WSL（需要 Windows、WSL 與 VS Code 的 WSL 擴充功能）

- [ ] **從 Windows 開啟時的提示**
  - **做**：在 Windows 的 VS Code 開啟 `\\wsl.localhost\<發行版>\…` 底下的 repo，打開 Git 記錄。
  - **應該看到**：
    - 沒裝 WSL 擴充功能時，通知有「安裝 WSL 擴充功能」；按下後，延伸模組頁列出它。
    - 已安裝時，通知有「在 WSL 中重新開啟」；按下後，同一個視窗改連 WSL 並開啟同一個資料夾。
    - Git 記錄說明這個資料夾在 WSL 裡。Windows 的 Git 已把它加進 `safe.directory` 時照常顯示記錄。
    - 按「不再顯示」後重新載入視窗，不再出現通知。
- [ ] **在 WSL 端執行**
  - **做**：用 WSL 擴充功能開啟同一個 repo，在 WSL 端安裝 Branchloft。
  - **應該看到**：Git 記錄、提交、擱置與 diff 正常；在終端機建立 commit 後，記錄會自動更新。

## 7. 擱置（只在真實 VS Code 才看得到的部分）

擱置的操作、取回對話框、衝突、匯出匯入都有 UI 測試；這裡只測 UI 測試模擬不到的部分。先執行 `node scripts/make-shelf-fixture.mjs init`，用 VS Code 開 `branchloft-test/shelf`。以下 `F <情境>` 指 `node scripts/make-shelf-fixture.mjs <情境>`：每個情境會把兩個 repo 還原成同一個起點（含清掉擱置、儲藏）再做出修改，執行後在提交視窗按重新整理。`F status` 顯示兩個 repo 的工作區、暫存區、儲藏筆數與擱置。

「選取」指點列（Ctrl＋點加選），不是勾選框；擱置只看選取的檔案。

- [ ] **擱置與取回的實際檔案**
  - **做**：`F basic`。提交分頁選取四個檔案 → 右鍵「Shelve Changes…／擱置變更…」→ 名稱「測試」。再到「Shelf／擱置」分頁雙擊「測試」→ 取回。
  - **應該看到**：
    - 擱置後四個檔案從提交分頁消失，編輯器裡開著的檔案內容變回原本；`F status` 兩個 repo 工作區乾淨、stash 0 筆、各一筆擱置且 id 相同。
    - 擱置分頁雙擊檔案開的 diff：左邊是原本、右邊是擱置的內容。
    - 取回後提交分頁多一個 changelist「測試」，裡面是兩個已追蹤檔；兩個新檔在未追蹤的檔案。
- [ ] **只擱置選取的段落**
  - **做**：`F hunks`。對 `src/hunks.txt` 右鍵「Select Changes to Commit…／選取要提交的區段…」→ 取消第二段（SECOND CHANGE）→ 套用；選取該檔 → 擱置。
  - **應該看到**：輸入框提示只擱置選取的段落；編輯器裡的檔案第 2 行變回原本、第 29 行仍是 `SECOND CHANGE`；取回後兩段都在。
- [ ] **衝突在合併編輯器的標示**
  - **做**：`F conflict`。擱置 `src/clash.txt`（名稱「衝突」）→ `F conflict-commit` → 取回「衝突」→ 在打開的衝突清單雙擊該檔（Branchloft 的三方合併分頁）。
  - **應該看到**：衝突清單自動打開；三方合併分頁中，對方那一側的標題是「Shelf: 衝突／擱置：衝突」（VS Code 內建的合併編輯器用自己的標題，不受影響）。
- [ ] **匯出與檔案總管匯入**
  - **做**：`F basic`。擱置四個檔案（名稱「測試」）→ 右鍵「Export Patch…／匯出 Patch…」→ 選 `patches` 資料夾 → 刪除這筆 → 在檔案總管對 `patches/測試-api.patch` 右鍵 → Branchloft →「匯入 Patch 到擱置…」。
  - **應該看到**：`patches` 出現「測試-api.patch」「測試-web.patch」，可用 `git apply --check` 套用；匯入後自動切到擱置分頁並出現新的一筆，工作區不變。

