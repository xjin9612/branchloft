# 功能規格：Branchloft for Git

目標：在 VS Code 底部 Panel 重現 IntelliJ Git 工具視窗的三欄連動體驗（Branches｜Log｜變更檔案＋詳情）。

優先級：**P0** = MVP 必備｜**P1** = 第二階段｜**P2** = 之後再做

---

## 1. 工具視窗框架

| # | 功能 | 優先級 |
|---|---|---|
| 1.1 | 底部 Panel 的 `WebviewView`，三欄版面 | P0 |
| 1.2 | 三欄分隔線可拖曳，寬度記憶（per workspace） | P0 |
| 1.3 | 左欄（Branches）、右欄（Details）可收合 | P0 |
| 1.4 | 主題跟隨 VS Code（`--vscode-*` CSS 變數），淺色／深色／高對比皆可用 | P0 |
| 1.5 | 多個 Log 分頁，各自保留篩選條件；從檢視選單的「New Log Tab」或分支右鍵選單新增，`×` 關閉（第一個分頁不能關閉） | P1 |
| 1.6 | 多 repo 工作區：切換 repo 或合併顯示；在每個工作區資料夾下往下找 `branchloft.scanDepth` 層（預設 3），略過 `branchloft.scanExclude` 的資料夾 | P1 |
| 1.7 | 檔案系統／`.git` 變動時自動重新整理（debounce） | P0 |

## 2. 左欄：Branches

| # | 功能 | 優先級 |
|---|---|---|
| 2.1 | 樹狀結構：`HEAD (Current Branch)`／`Local`／`Remote/<remote>`／`Tags` | P0 |
| 2.2 | 依 `/` 自動分資料夾（`feat/`、`fix/`…），可收合；也可以依 repo 分組，此時同名 branch 分開列出 | P0 |
| 2.3 | 目前 branch 特殊圖示與高亮 | P0 |
| 2.4 | `Branch or tag` 即時搜尋過濾 | P0 |
| 2.5 | 點選 branch／tag → 中欄 Log 篩選到該 ref，或改成只定位到它的最新 commit | P0 |
| 2.6 | 雙擊 branch → checkout；多個 repo 有同名 branch 時，確認後一起 checkout | P0 |
| 2.7 | Favorite ★：標記、置頂、「只顯示 favorite」開關 | P1 |
| 2.8 | 顯示 ahead / behind 數量（相對 upstream） | P1 |
| 2.9 | 在 Log 定位選取的 branch（⊕）、全部展開／收合 | P1 |
| 2.10 | 工具列：新增 branch、刪除、fetch | P1 |
| 2.11 | Branch 右鍵選單：checkout、new branch from、rename、delete、merge into current、rebase current onto、compare with current、push、update（目前 branch 執行 pull，其他 branch 只做 fast-forward） | P1 |
| 2.12 | Tag 右鍵選單：checkout、delete、push tag | P2 |

## 3. 中欄：Commit Log

### 3.1 篩選列

| # | 功能 | 優先級 |
|---|---|---|
| 3.1.1 | `Text or hash` 搜尋：比對 message；輸入 7 碼以上、且沒有 Branch／User／Paths／Date 篩選時，也找 hash | P0 |
| 3.1.2 | Regex（`.*`）、大小寫（`Cc`）開關 | P0 |
| 3.1.3 | **Branch 篩選**：下拉多選，可 `×` 清除 | P0 |
| 3.1.4 | **User 篩選**：下拉列出 repo 內所有作者、`me`（各 repo 的 `user.name`）；可輸入多值，以 `\|` 或換行分隔，`Ctrl+Enter` 完成 | P0 |
| 3.1.5 | **Date 篩選**：最近 24 小時／7 天／30 天／90 天／1 年、自訂區間 | P1 |
| 3.1.6 | **Paths 篩選**：選擇 repo 或資料夾，只顯示動到它的 commit；單一檔案用 Show Git History。工具列的 Fetch、Pull、Push 也以這裡選取的 repo 為範圍 | P1 |
| 3.1.7 | 排序切換：拓撲序（預設，同一條分支排在一起）／日期序 | P1 |
| 3.1.8 | 篩選條件組合（AND），篩選中的 chip 可個別移除 | P0 |
| 3.1.9 | 工具列：Pull、Push、前往 HEAD、重新整理、檢視選項（👁） | P0 / P1 |

### 3.2 表格與 Graph

| # | 功能 | 優先級 |
|---|---|---|
| 3.2.1 | Commit graph：lane 分配、合併／分叉連線、節點；有文字、User 或 Paths 篩選時只畫簡化的連線 | P0 |
| 3.2.2 | Lane 著色：沿第一個 parent 延續同一個顏色 | P0 |
| 3.2.3 | HEAD 節點特殊樣式（空心圓 ◎） | P0 |
| 3.2.4 | 欄位：Graph、Subject、Author、Date、**Hash**；Author、Date、Hash 可顯示／隱藏、可調寬 | P0 |
| 3.2.5 | Ref 標籤貼在 subject 右側：branch、remote、**tag（如 `v3.8.2`）** | P0 |
| 3.2.6 | 本地與遠端的同名分支在同一點時**合併為單一標籤**（`origin & release_xxx`） | P0 |
| 3.2.7 | 長 ref 名稱以省略號截短，hover 顯示全名 | P1 |
| 3.2.8 | Author 標 `*` 表示 author ≠ committer，tooltip 顯示兩者 | P1 |
| 3.2.9 | 自己的 commit 粗體或標示（可設定） | P2 |
| 3.2.10 | 選中列、hover 列高亮；不在選取 commit 路徑上的列淡化（可在檢視選單切換） | P1 |
| 3.2.11 | 點選可收合的 lane 收合該分支，點收合列展開 | P2 |
| 3.2.12 | 長線性分支折疊／展開 | P2 |

### 3.3 互動

| # | 功能 | 優先級 |
|---|---|---|
| 3.3.1 | 鍵盤上下移動，選中即更新右欄 | P0 |
| 3.3.2 | 多選 commit（Ctrl／Shift，最多 200 列），右欄顯示合併變更；限同一個 repo、不含合併 commit 時，可一次 cherry-pick 或 revert | P1 |
| 3.3.3 | `Ctrl+G` 跳到 hash／branch／tag（hash 輸入 4 碼以上，只找已載入的 commit） | P1 |
| 3.3.4 | Commit 右鍵選單：copy hash、checkout revision、new branch、new tag、cherry-pick、revert、reset current branch to here（soft／mixed／hard）、compare with local | P1 |
| 3.3.5 | Commit 右鍵選單的 Interactively Rebase from Here：pick、reword、edit、squash、fixup、drop。需要已簽出的 branch，範圍不能有合併 commit，最舊的一筆不能 squash 或 fixup | P2 |
| 3.3.6 | rebase、merge、cherry-pick、revert 進行中時，Log 上方顯示繼續與中止；rebase 與 cherry-pick 另有略過 | P1 |

## 4. 右欄：變更檔案＋詳情

### 4.1 變更檔案樹

| # | 功能 | 優先級 |
|---|---|---|
| 4.1.1 | 依目錄分組的樹狀清單 | P0 |
| 4.1.2 | 單一子目錄路徑壓縮（`src\main`） | P0 |
| 4.1.3 | 資料夾顯示檔案數（`2 files`） | P0 |
| 4.1.4 | 檔名依變更類型上色：新增／修改／刪除／重新命名 | P0 |
| 4.1.5 | 雙擊或 Enter 開啟原生 diff（`vscode.diff`，圖片也適用），diff 標題列可切換上一個／下一個檔案，或從清單（依儲存庫與資料夾分組、可搜尋）選一個；提交視窗、儲藏、擱置、Push 開的 diff 也適用 | P0 |
| 4.1.6 | 樹狀／平鋪切換、展開／收合全部 | P1 |
| 4.1.7 | 工具列：Show Diff。右鍵：Revert Selected Changes（可多選；只改工作目錄，不建立 commit。有衝突時衝突檔案寫入暫存區並打開衝突清單；檔案另有未暫存的修改而衝突時，整批不套用）、Show Git History（清掉其他篩選，只列出改過這個檔案的 commit；重新命名的檔案包含舊路徑） | P1 |
| 4.1.8 | 依模組／repo 分組（`web-app 2 files`） | P2 |
| 4.1.9 | Log、儲藏、擱置與對話框的變更檔案：`Ctrl+C` 複製選取檔案的檔名；資料夾複製 repo 內的相對路徑、repo 列複製 repo 名稱 | P1 |
| 4.1.10 | Log、儲藏、擱置的變更檔案：`F4` 開啟選取檔案的工作目錄版本（Jump to Source；可在鍵盤快速鍵改鍵） | P1 |
| 4.1.11 | 檔案右鍵選單（也可用選單鍵／Shift+F10）：Show Diff、Open File、Open Repository Version、Select In…、Show Git History、Revert Selected Changes…、Copy File Name、Copy Path | P1 |
| 4.1.12 | `Alt+F1` Select In：在檔案總管檢視、系統檔案管理員或整合式終端機（開在檔案所在的資料夾）中顯示選取的檔案，適用範圍同 `F4`。SSH、容器等遠端環境沒有系統檔案管理員（可在鍵盤快速鍵改鍵） | P1 |

### 4.2 Commit 詳情

| # | 功能 | 優先級 |
|---|---|---|
| 4.2.1 | 完整 commit message（多行） | P0 |
| 4.2.2 | 短 hash（可點擊複製）、作者名稱與 email、時間 | P0 |
| 4.2.3 | 該 commit 上的所有 ref（HEAD、branch、remote、tag） | P0 |
| 4.2.4 | `In N branches: ... Show all`（包含該 commit 的 branch） | P1 |
| 4.2.5 | message 中的 issue 編號轉連結（可設定 pattern）；未設定時，`#123` 連到遠端 `origin` 的 issue 頁面 | P2 |

## 5. 檔案層級整合

| # | 功能 | 優先級 |
|---|---|---|
| 5.1 | 編輯器／檔案總管右鍵 Show Git History：在目前的 Log 分頁清除其他篩選，只顯示該路徑的歷史 | P1 |
| 5.2 | Annotate：切換 VS Code 內建的 Git Blame 標註（寫入使用者設定，需要 VS Code 1.96 以上） | P2 |
| 5.3 | 在 WSL 端執行；從 Windows 開啟 `\\wsl.localhost\…` 時，提示改用 WSL 擴充功能開啟（可設為不再顯示）；找不到 repo 時，Log 也說明原因 | P1 |
| 5.4 | 檔案總管右鍵的 Branchloft 子選單：顯示 Git 歷史、與分支或標籤比較…、儲藏變更…、取消儲藏…；選取 `.patch`／`.diff` 檔時另有「匯入 Patch 到擱置…」 | P1 |
| 5.5 | Git 主控台：「輸出」面板的 Branchloft 頻道記錄 git 指令、耗時與錯誤輸出。預設顯示 commit、push 這類寫入指令；記錄層級調成「追蹤」時，連 `log`、`status` 這類讀取指令也顯示 | P2 |
| 5.6 | 最佳化儲存庫：在 `.git/objects/info` 寫入 commit-graph（`git commit-graph write --reachable --changed-paths`），加快載入歷史與路徑篩選。不改 commit 與工作目錄的檔案，不會被推送；它是快取，可以刪除。Git 不支援 `--changed-paths` 時只加快載入歷史。量測結果見 [ROADMAP.md](ROADMAP.md) 的 5.4 | P2 |
| 5.7 | 介面語言：英文與繁體中文，可跟隨 VS Code 或自行指定 | P1 |

## 5A. 擱置（Shelf）

| # | 功能 | 優先級 |
|---|---|---|
| 5A.1 | 提交視窗選取檔案「擱置變更…」：修改、刪除、未追蹤檔案；可跨多個 repo 成為同一筆；可選擇保留工作目錄；已修改的檔案可只擱置選取的段落。同一個 repo 的多個 worktree 各自成為一筆 | P1 |
| 5A.2 | 只擱置選取的路徑（沒選的已暫存檔案不受影響）；存成 `refs/branchloft/shelf/<id>`，不在 stash 清單 | P1 |
| 5A.3 | 「擱置」分頁：清單（名稱、儲存庫、時間，可多選刪除）、檔案依 repo 分組（可多選）、diff；同一個 repo 開啟多個 worktree 時，列在擱置時所在的那一個 | P1 |
| 5A.4 | 取回對話框：勾選 repo／檔案、放進 changelist（預設擱置名稱；未追蹤的檔案仍列在未追蹤）、取回的檔案預設從擱置移除（可取消，其餘保留）、已存在的未追蹤檔案勾選才覆蓋；擱置時暫存的版本一併放回暫存區，放不回去的檔案保留在擱置並提示 | P1 |
| 5A.5 | 取回有衝突：衝突標記留在檔案、自動打開衝突清單，「對方」標示擱置名稱 | P1 |
| 5A.6 | 改名、刪除；匯出 `.patch`（每個 repo 一個檔）、匯入 `.patch`（能套用到多個 repo 時由使用者選擇，不動工作區）。patch 不記錄哪些變更已暫存 | P2 |
| 5A.7 | 擱置中途失敗時還原工作區；還原不了時，變更保留在擱置或 stash 清單，錯誤訊息指出在哪裡 | P1 |
| 5A.8 | 多選擱置時由舊到新依序取回；有衝突、失敗或取消就停下 | P1 |

移除選取的段落前會重新比對檔案。前面多了幾行仍可擱置。Git 記錄的執行權限變更會隨選取的段落一起擱置。若找不到原段落或權限變更已不同，會中止並保留工作區的新內容。

擱置不支援子模組。新增、刪除、改名或換成其他類型時，請改用提交。選到這些路徑、上層、下層或 `.gitmodules` 的任何段落，兩種擱置模式都會在移動檔案前中止，並列出要取消選取的項目。

只有子模組版本不同時，擱置會略過並提示。暫存區和工作區各自保留原版本。若只選子模組，就不建立擱置。沒有結構變更時，網址或分支等設定可照常擱置。

未追蹤的巢狀 repo 或 worktree 會留在原地。擱置會略過它們並提示，取回時也會保留落在裡面的項目。若工作區或暫存區的 `.gitmodules` 仍登記該路徑，則依子模組規則處理。

取回舊擱置或匯入的 patch 時，對話框會停用子模組及與它衝突的路徑，並說明原因。有結構變更時，`.gitmodules` 也會留在擱置。其他檔案照常取回。

「還原選取的變更」不寫入子模組的暫存記錄。子模組的新增、改名或刪除及配對設定須手動還原。

## 5B. 提交視窗與儲藏

| # | 功能 | 優先級 |
|---|---|---|
| 5B.1 | 勾選檔案或段落後提交，一個訊息可提交到多個 repo；Amend、Sign-off、略過 Git hook、提交並推送…。各 repo 分別提交，其中一個失敗時，其他已成功的 commit 保留，也不打開 Push 對話框 | P1 |
| 5B.2 | 沒勾選的檔案保留暫存內容；整檔提交後，暫存區更新為提交的版本；逐段提交保留所選段落以外的暫存修改。暫存內容無法合併或無法更新時保留原樣並警告，說明如何檢查 | P1 |
| 5B.3 | 選好段落後檔案自動勾選；全部段落都選時視為整個檔案；直接切換檔案或群組的勾選框會取消逐段選取 | P1 |
| 5B.4 | Changelist：新增、改名、刪除、設為使用中、把檔案移到另一個 changelist | P1 |
| 5B.5 | 依目錄、repo 或模組分組；顯示未追蹤的檔案，已忽略的檔案可切換顯示 | P1 |
| 5B.6 | 捨棄變更會將已追蹤檔案及暫存內容還原至上次提交。新增檔案只移出暫存區，未追蹤檔案不處理。子模組只還原上層 repo 的暫存記錄。若子模組仍在不同版本，會提示手動切換 | P1 |
| 5B.7 | 把未追蹤的檔案加入 `.gitignore` | P1 |
| 5B.8 | 「儲藏」分頁：列出各 repo 的 stash、檔案與 diff；套用、連同暫存區套用、彈出、刪除、全部清除 | P1 |

## 5C. 同步

| # | 功能 | 優先級 |
|---|---|---|
| 5C.1 | 工具列的 Fetch、Pull、Push 對 Paths 選取的 repo 執行，其他篩選不影響；Pull 略過沒有 upstream 或 detached HEAD 的 repo；「提交並推送」只包含剛提交的 repo | P1 |
| 5C.2 | Push 對話框列出各 repo 要推送的 commit（最多 500 筆）與檔案；可一併推送指向這些 commit 的附註標籤，或只推送到分支上指定的 commit | P1 |
| 5C.3 | Force Push 一律使用 `--force-with-lease`：遠端有本機沒抓過的 commit，或遠端分支在預覽後變動時拒絕 | P1 |

## 5D. 合併衝突

| # | 功能 | 優先級 |
|---|---|---|
| 5D.1 | 衝突清單列出各 repo 的衝突檔案，可多選採用我的或他們的。採用已刪除的一側會刪除檔案。採用子模組版本時，須先在子模組內切換到該版本 | P1 |
| 5D.2 | 三方合併：雙方都有內容的衝突可用；一邊刪除時只能採用某一邊；不是 UTF-8 的文字檔改用其中一側或 VS Code 合併編輯器 | P1 |
| 5D.3 | `≫`、`≪` 取用左右兩側，`✕` 忽略；「逐行」模式對衝突區塊逐行操作。按鈕會重算該段，取代手動編輯 | P1 |

## 5E. 固定的按鍵

可改鍵的快捷鍵與 Git 記錄的常用按鍵見 README。對話框大多以 `Ctrl+Enter` 確認、`Esc` 關閉。

| 位置 | 按鍵 |
|---|---|
| Git 記錄 | `Shift` 加移動鍵延伸選取；`Enter` 展開收合列 |
| 提交清單 | `↑↓←→` 移動與展開／收合、`Shift+↑↓` 延伸選取、空白鍵勾選、`Enter` 開啟 diff |
| 儲藏清單 | `↑↓` 移動、`Enter` 套用 |
| 擱置清單 | `↑↓` 移動、`Enter` 取回、`Delete` 刪除 |
| 互動式 rebase | `Alt+↑↓` 調整順序，`P` `E` `R` `S` `F` `D` 設為 pick、edit、reword、squash、fixup、drop |
| 三方合併 | `F7`／`Shift+F7` 下一處／上一處、`Ctrl+Z` 復原、`Ctrl+Y` 或 `Ctrl+Shift+Z` 重做、`Ctrl+Enter` 套用；改過內容後 `Esc` 不關閉 |
| 衝突清單 | `↑↓`、`Shift+↑↓`、`Ctrl+A` 選取，`Enter` 開啟合併 |

## 6. 非功能需求

| # | 項目 | 目標 |
|---|---|---|
| 6.1 | 虛擬捲動 | 10 萬 commit 捲動維持流暢 |
| 6.2 | 分批載入 | 首屏 < 500ms（以 1 萬 commit repo 為基準），背景補載 |
| 6.3 | Graph 計算 | 增量計算，不阻塞 UI（必要時放 Web Worker） |
| 6.4 | Git 存取 | 直接呼叫 `git` CLI 並解析，不依賴 libgit2 |
| 6.5 | 依賴 | Webview 不使用前端框架，原生 TS + Canvas |
| 6.6 | 設定項 | 見 README 的「設定」；欄位與高亮在檢視選單切換 |

---

## MVP（P0）範圍摘要

三欄框架＋主題 → Branches 樹（分資料夾、搜尋、點選篩選、checkout）→ Log 表格（graph、ref 標籤、hash 欄、Text／Branch／User 篩選）→ 變更檔案樹＋原生 diff → Commit 詳情 → 虛擬捲動與分批載入。
