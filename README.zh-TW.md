<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="Branchloft for Git">
</p>

<h1 align="center">Branchloft for Git</h1>

<p align="center"><strong>在 VS Code 使用 IntelliJ 風格的 Git 工具視窗，為含有多個 repo 的工作區設計。</strong></p>

<p align="center">
  <a href="https://github.com/xjin9612/branchloft/releases/latest"><img src="https://img.shields.io/github/v/release/xjin9612/branchloft" alt="最新版本"></a>
  <a href="https://github.com/xjin9612/branchloft/actions/workflows/ci.yml"><img src="https://github.com/xjin9612/branchloft/actions/workflows/ci.yml/badge.svg" alt="測試"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 授權"></a>
  <a href="#隱私與安全"><img src="https://img.shields.io/badge/data%20collected-none-brightgreen" alt="不收集任何資料"></a>
</p>

<p align="center"><a href="README.md">English</a> | 繁體中文</p>

把工作區裡所有 repo 的 commit 放進同一個 Git 記錄，畫出提交圖，可以依分支、作者、路徑或日期篩選。提交時只送出你勾選的檔案或段落，並用 Changelist 整理手上的工作。可以跨多個 repo 一次擱置變更、以互動式 rebase 整理 commit，在三方合併畫面解決衝突。

![Git 記錄：分支樹、合併兩個 repo 的提交圖，以及選取 commit 的變更檔案與詳情](docs/screenshots/zh-TW/1-log.png)

## 安裝

- **VS Code Marketplace**：在「延伸模組」搜尋 *Branchloft for Git*，或在快速開啟（`Ctrl+P`）執行 `ext install xjin9612.branchloft`
- **Open VSX**（VSCodium、Cursor 等）：[xjin9612/branchloft](https://open-vsx.org/extension/xjin9612/branchloft)
- **VSIX**：從 [Releases](https://github.com/xjin9612/branchloft/releases) 下載，再執行「延伸模組: 從 VSIX 安裝…」

安裝後按 `Alt+9` 打開 Git 記錄、`Alt+0` 打開提交視窗，或點活動列的「Git 歷程」與「提交」圖示。需要 VS Code 1.90 以上與 Git 2.34 以上。新版本的變更見 [CHANGELOG](CHANGELOG.md)（英文）。

## 特色

### 所有 repo 在同一個記錄

工作區裡每個 repo 的 commit 依時間合併成一個記錄，各自有自己的提交圖線條與色條。不同 repo 中同名的分支合成一項，雙擊 `feature/login` 就能在有這個分支的 repo 一起簽出。Paths 篩選可以只看部分 repo 或資料夾。工具列的 Fetch、Pull、Push 對 Paths 選取的 repo 執行。

### 在提交視窗選擇檔案或段落

勾選要提交的檔案，或只挑檔案中的某幾段；挑好後再點該檔案的勾選框，會改回整個檔案。用 Changelist 分組變更，一個訊息提交到多個 repo，也可以 Amend、Sign-off 或「提交並推送」。各 repo 分別提交，可能有的成功、有的失敗。沒勾選的檔案保留原本的暫存內容。整檔提交會用工作目錄的版本取代該檔案的暫存版本，不另外確認。逐段提交會保留同一檔案中另外暫存的修改。

![提交視窗：兩個 Changelist、一個只選了部分段落的檔案，以及提交訊息框](docs/screenshots/zh-TW/2-commit.png)

### 跨 repo 擱置變更

不提交，先把選取的列（不是勾選的檔案）放到一邊，多個 repo 的變更算同一筆，也可以在工作目錄保留一份。之後可以全部或只取回部分檔案，放進指定的 Changelist。取回的檔案預設從擱置移除，可以取消這個選項。擱置存在 repo 裡，不會出現在 stash 清單，也可以匯出成 `git apply` 與 IntelliJ 都能讀的 `.patch` 檔。子模組的變更不能擱置，請改用提交。

![取回擱置：勾選兩個 repo 的檔案並選擇要放進的 Changelist](docs/screenshots/zh-TW/3-shelf.gif)

### 拖曳整理的互動式 rebase

拖曳或按 `Alt+↑↓` 調整 commit 順序，每筆可選 pick、reword、edit、squash、fixup 或 drop。範圍內有合併 commit 時不支援。rebase、merge、cherry-pick 或 revert 進行中時，記錄上方會出現「繼續」與「中止」，rebase 與 cherry-pick 另有「略過」。

![在互動式 rebase 分頁把一筆 commit 拖到新位置，再改成 squash](docs/screenshots/zh-TW/4-rebase.gif)

### 三方合併解決衝突

「衝突」分頁列出所有衝突的檔案，可以「採用我的」「採用他們的」或「合併…」。其中一邊刪除檔案時，只能採用某一邊。合併分頁並排顯示我的、可編輯的結果與他們的：≫ 和 ≪ 取用該段，✕ 忽略。請先用按鈕，再手動編輯；按鈕會取代你在該段的手動編輯。子模組衝突請先在子模組內切換到要採用的版本。

![三方合併分頁：一個衝突已解決、一個還沒處理](docs/screenshots/zh-TW/5-merge.png)

## 其他功能

更多細節見 [docs/FEATURES.md](docs/FEATURES.md)。

- **Git 記錄**：多個分頁各自保留篩選，支援 regex 搜尋，可依日期排序。多選 commit 可查看合併後的變更；同一個 repo 的可以一次 cherry-pick 或 revert。右鍵選單有簽出、reset、新增分支或標籤，以及只推送到指定的 commit。
- **分支**：依資料夾或 repo 分組，有我的最愛與領先、落後數量。可以新增、重新命名、刪除、合併、rebase、比較、更新與推送。
- **提交視窗**：未追蹤與已忽略的檔案、捨棄變更（連同暫存的內容）、加入 `.gitignore`、略過 Git hook，以及列出所有 repo 儲藏內容的「儲藏」分頁。
- **變更檔案**：雙擊開啟 VS Code 的 diff（包含圖片），標題列的按鈕可切換檔案。「顯示 Git 歷史」列出改過該檔案的 commit。「還原選取的變更」在工作目錄還原 commit 中選取的檔案，不建立 commit。
- **推送**：對話框列出各 repo 要推送的內容。Force Push 使用 `--force-with-lease`。
- **VS Code 其他地方**：檔案總管右鍵有 Git 操作，編輯器右鍵可切換 Git Blame 標註（需要 VS Code 1.96 以上）。「輸出」面板的 *Branchloft* 頻道記錄 commit、push 這類寫入指令。

## 快捷鍵

以下可以改鍵：點 Git 記錄標題列的齒輪 →「鍵盤快速鍵」，或在 VS Code 的「鍵盤快速鍵」搜尋 *Branchloft*。macOS 以 `Cmd` 代替 `Ctrl`。

| 按鍵 | 位置 | 動作 |
|---|---|---|
| `Alt+9` | 任何地方 | 顯示 Git 記錄 |
| `Alt+0` | 任何地方 | 顯示提交視窗 |
| `Ctrl+Alt+PageUp`／`Ctrl+Alt+PageDown` | 從 Branchloft 開啟的 diff | 上一個／下一個變更檔案 |
| `F4` | Git 記錄、儲藏、擱置的變更檔案 | 開啟工作目錄的檔案 |
| `Alt+F1` | 同 `F4` | 在其他位置顯示：檔案總管檢視、系統的檔案管理員、終端機 |

常用的固定按鍵：

| 按鍵 | 位置 | 動作 |
|---|---|---|
| `↑` `↓` `PageUp` `PageDown` `Home` `End` | Git 記錄 | 移動選取 |
| `Shift+↑↓`、`Ctrl`／`Shift`+點選、`Ctrl+A` | Git 記錄 | 多選 commit |
| `Ctrl+C` | Git 記錄 | 複製選取 commit 的 hash |
| `Ctrl+F` | Git 記錄 | 聚焦搜尋框；在搜尋框按 `Esc` 清除文字篩選 |
| `Ctrl+G` | Git 記錄 | 前往雜湊、分支或標籤 |
| `Shift+F10` 或選單鍵 | Git 記錄、分支、提交視窗 | 開啟右鍵選單 |
| 空白鍵 | 提交視窗 | 勾選或取消勾選選取的檔案 |
| `Enter` | 變更檔案 | 顯示差異 |
| `Ctrl+C` | 變更檔案（「提交」分頁除外） | 複製檔名（資料夾則複製 repo 內的路徑） |
| `Ctrl+Enter` | 提交訊息框 | 提交 |

## 設定

多數設定可以從 Git 記錄或提交視窗標題列的齒輪修改，立即生效。

| 設定 | 預設值 | 說明 |
|---|---|---|
| `branchloft.maxCommits` | `50000` | 記錄最多載入的 commit 數（所有 repo 合計，上限 200000） |
| `branchloft.autoRefresh` | `true` | refs／HEAD 變動時自動重新整理 |
| `branchloft.defaultFavoriteBranches` | `["main", "master"]` | 預設的我的最愛分支（本機與遠端）；工作區有自己的清單後改用該清單；`[]` 為不預設 |
| `branchloft.scanDepth` | `3` | 在每個工作區資料夾下往下掃描幾層找 repo |
| `branchloft.scanExclude` | `node_modules`、`target`… | 掃描時略過的資料夾名稱 |
| `branchloft.language` | `auto` | 面板、對話框與訊息的語言：`auto`（跟隨 VS Code）、`en`、`zh-tw` |
| `branchloft.issueLinks` | `[]` | 把提交訊息中的 issue 編號轉成連結，例如 `{ "pattern": "PROJ-(\\d+)", "url": "https://tracker.example.com/browse/PROJ-$1" }`。`$1`… 為群組，`{repo}` 為 repo 的網頁網址。未設定時，`#123` 連到遠端 `origin` 的 issue 頁面 |

## 隱私與安全

Branchloft for Git 不收集任何資料，也沒有遙測。它在你的電腦上執行 `git` 指令，只有在你執行 Fetch、Pull、Push 這類遠端操作時，才由 git 連網。issue 連結只在你點擊時用瀏覽器打開。

需要信任工作區才會啟用：repo 的 Git 設定與 hook 可以執行任意指令，所以在受限模式下不會執行。硬重設（hard reset）、Force Push、捨棄變更、刪除遠端分支或尚未合併的分支，這類可能遺失內容的操作都會先確認。

## 常見問題

**它會取代 VS Code 的「原始檔控制」嗎？**<br>
不會，兩者可以一起用。提交視窗提交的是在它裡面勾選的檔案與段落，不是你在「原始檔控制」暫存的內容。

**擱置存在哪裡？會被推送嗎？**<br>
每個 repo 把自己那部分存在 `refs/branchloft/shelf/` 底下。一般的 `git push` 不會推送，`git stash list` 也看不到。要帶到另一台電腦，請用「匯出 Patch…」；patch 不記錄哪些變更已暫存。

**很大的 repo 記錄很慢。**<br>
在命令選擇區執行「Branchloft: 最佳化儲存庫（加快歷史讀取）」。它寫入 Git 的 commit-graph 檔，加快載入與路徑篩選。它不改任何 commit 或工作目錄的檔案，也不會被推送。

**可以用在 WSL 裡的 repo 嗎？**<br>
可以，請用 VS Code 的 [WSL 擴充功能](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-wsl)開啟資料夾（命令選擇區的 *WSL: Reopen Folder in WSL*，或在 WSL 終端機執行 `code .`），並在 WSL 端安裝 Branchloft。從 Windows 直接開 `\\wsl.localhost\…` 時，Windows 的 Git 會拒絕讀取，或非常慢。

**有些 repo 沒有出現。**<br>
請調高 `branchloft.scanDepth`、檢查 `branchloft.scanExclude`，或把該資料夾加入工作區。

## 參與開發

歡迎到 [issues](https://github.com/xjin9612/branchloft/issues) 回報問題或提出想法。建置、測試、發佈流程與程式架構見 [CONTRIBUTING.zh-TW.md](CONTRIBUTING.zh-TW.md)。

## 授權

[MIT](LICENSE)

本專案受 IntelliJ IDEA 的 Git 工具視窗啟發，與 JetBrains 無關聯，也未獲其背書。
