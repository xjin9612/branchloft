# 待辦清單（Roadmap）

尚未完成的項目見最下方；編號對應本文件或 [FEATURES.md](FEATURES.md)。

---

## 與 VS Code 內建 Git 的差距

| 功能 | 內建 Git | Branchloft | 規劃 |
|---|---|---|---|
| 歷史與 graph | Source Control Graph（較陽春） | ✅ 完整 | — |
| 多 repo 合併檢視 | 各 repo 分開 | ✅ | — |
| 檔案歷史 | Timeline | ✅ 顯示 Git 歷史 | — |
| Checkout branch | ✅ | ✅ | — |
| Fetch／Pull／Push／Sync、ahead/behind | ✅ | ✅ | — |
| Branch 建立／改名／刪除／merge／rebase | ✅ | ✅ | — |
| Commit 操作：cherry-pick／revert／reset／建 tag | 部分（指令面板） | ✅ | — |
| Stash 建立／套用／刪除 | ✅ | ✅ | — |
| Shelf（跨 repo 擱置、匯出／匯入 patch） | ❌ | ✅ | — |
| 變更清單、部分提交、discard、commit／amend | ✅（stage 模型） | ✅ Commit 視窗（勾選檔案或段落） | — |
| Blame | ✅ 內建 | ✅ 右鍵切換內建 blame | — |
| 合併衝突處理 | ✅ 合併編輯器 | ✅ 衝突清單與三方合併（可改用內建合併編輯器） | — |
| 編輯器行號旁的變更標示 | ✅ | ❌ | 沿用內建 |
| Clone／Init／Remote 管理 | ✅ | ❌ | 沿用內建 |

定位：**歷史、branch、同步、stash、commit、合併衝突由 Branchloft 負責（IntelliJ 式勾選提交）；內建 Source Control 仍可並用**——Commit 視窗透過暫時 index 提交，保留未勾選檔案的暫存內容。整檔提交時，暫存區更新為提交版本。逐段提交保留其他暫存修改。行號旁的變更標示綁定 VS Code 的 SCM 介面，重做的成本高且會和內建重複。

---

## 階段二：取代內建的日常操作

| # | 項目 | 說明 |
|---|---|---|
| 2.1 | ✅ 同步 | Fetch 在 Branches 工具列；Pull／Push 在 Log 工具列；Push 先開對話框（待推 commit、檔案、Push tags、下拉 Force Push）；右鍵 Push All up to Here；Branches 樹顯示 ahead／behind（↑↓）；多 repo 時一次對所選 repo 執行 |
| 2.2 | ✅ Branch 右鍵選單 | Checkout、New Branch from…、Rename、Delete、Merge into Current、Rebase Current onto、Compare with Current、Push、Update（有 upstream 時） |
| 2.3 | ✅ Commit 右鍵選單 | Cherry-pick、Revert、Reset Current Branch to Here（soft／mixed／hard）、New Branch、New Tag、Compare with Local |
| 2.4 | ✅ Stash | Commit 視窗的「儲藏」分頁：清單、檢視內容、Apply／Pop／Drop／Clear、從 Stash 建立 Branch、Stash 目前變更；檔案總管右鍵取消儲藏對話框 |
| 2.5 | ✅ 多選 commit | `Ctrl`／`Shift` 多選，右欄顯示合併後的變更 |
| 2.6 | ✅ 篩選提示 | 目前 branch 被 Branch 篩選排除時提示「HEAD 不在篩選中」，一鍵切回 |
| 2.7 | ✅ Date 篩選 | 最近 24 小時／7 天／30 天／90 天／1 年、自訂區間 |
| 2.8 | ✅ Favorite | 手動標記或取消 ★、置頂、「只顯示 favorite」 |

## 階段三：體驗補強

| # | 項目 | 說明 |
|---|---|---|
| 3.1 | ✅ 欄寬拖曳 | Author、Date、Hash 欄可拖曳調整並記憶 |
| 3.2 | ✅ 篩選下的 graph | 文字／User 篩選時畫簡化連線 |
| 3.3 | ✅ 多個 Log 分頁 | 各分頁保留自己的篩選條件 |
| 3.4 | ✅ Diff 導覽 | diff 標題列切換上一個／下一個變更檔案，或從清單選取；記錄、提交視窗、儲藏、擱置與 Push 開的 diff 都適用 |
| 3.5 | ✅ 檔案樹顯示 | 樹狀／平鋪切換、依檔案類型顯示圖示 |
| 3.6 | ✅ 繁中介面 | Webview 內文字接上 l10n |

## 階段四：進階

| # | 項目 | 說明 |
|---|---|---|
| 4.1 | ✅ Interactive rebase | pick／reword／edit／squash／fixup／drop、拖曳或 `Alt+↑↓` 調整順序；進行中的 rebase／merge 在 Log 上方顯示繼續／略過／中止 |
| 4.2 | ✅ Annotate（blame） | 沿用 VS Code 內建 blame，編輯器右鍵切換（不重做） |
| 4.3 | ✅ Issue 連結 | `branchloft.issueLinks` 自訂規則；預設 `#123` 連到遠端 issues |
| 4.4 | ✅ 路徑高亮與分支折疊 | 選取 commit 時淡化不在其路徑上的列；長線性分支折疊（👁 選單全部收合／展開、點收合列展開、點分支線收合；主線不收，分支頭尾保留，中間至少 3 筆才收） |
| 4.5 | ✅ 排序與前往 | 檢視選單切換依日期排序；`Ctrl+G` 前往雜湊、分支或標籤（雜湊只找已載入的 commit） |
| 4.6 | ✅ 還原選取的變更 | 在工作目錄反向套用 commit 中選取的檔案（可多選）；有衝突時打開衝突清單 |
| 4.7 | ✅ 檔案歷史 | 從 commit 的變更檔案右鍵打開該檔案的歷史 |

## 階段五：IntelliJ 風格 Commit 視窗 ✅

側邊欄 Commit 視窗（`Alt+0`）：勾選提交、部分提交（hunk）、Changelist、未追蹤／已忽略檔案、依目錄／repo／模組分組、Amend／Sign-off／略過 hooks、提交並推送、捨棄變更。透過暫時 index 提交，依勾選範圍更新內建 Source Control 的暫存區。

## 階段六：合併衝突處理 ✅

| # | 項目 | 說明 |
|---|---|---|
| 6.1 | ✅ 提交視窗的衝突群組 | 右鍵：開啟合併工具、接受我的／他們的、標記已解決；一邊刪除一邊修改的衝突只給保留／刪除；「合併進行中」提示條的「解決衝突…」 |
| 6.2 | ✅ 衝突清單分頁 | 各 repo 的衝突檔案；全部解決後直接繼續 |
| 6.3 | ✅ 三方合併分頁 | 我的／結果／他們的三欄；衝突區塊 ≫ ✕，「逐行」模式每行各自 ≫ ✕；結果欄可直接編輯；可改用 VS Code 合併編輯器；merge、rebase、cherry-pick、取消儲藏共用 |

## 階段七：擱置（Shelf）✅

| # | 項目 | 說明 |
|---|---|---|
| 7.1 | ✅ 擱置 | 提交視窗「擱置變更…」，可跨多個 repo 成為同一筆；可保留工作目錄；只記選取的路徑 |
| 7.2 | ✅ 擱置分頁 | 清單、檔案、diff、改名、多選刪除 |
| 7.3 | ✅ 取回對話框 | 勾選 repo／檔案、changelist、取回的檔案從擱置移除；衝突時打開衝突清單 |
| 7.4 | ✅ 匯出／匯入 patch | 每個 repo 一個 `.patch`；匯入時自動判斷 repo |
| 7.5 | ✅ 依序取回與部分段落 | 多筆擱置由舊到新依序取回；只擱置選取的段落 |

## 其他已完成

- Branches 工具列照 IntelliJ 順序、分組與點選行為選項；Branch 篩選串接選單
- Paths 篩選：Roots 勾選與跨 repo 資料夾選擇；repo 名稱欄
- Push、取消儲藏、hunk 選擇、互動式 rebase 改開在編輯器分頁
- 確認框顯示在面板內；介面語言可獨立切換（英文／繁中）
- 檔案總管右鍵 Branchloft 子選單
- Git 主控台：「輸出」面板的 Branchloft 頻道記錄每個 git 指令、耗時與失敗原因；錯誤通知可直接開啟
- 面板內設定框：Git 記錄與提交視窗標題列的齒輪，語言切換立即生效
- 無障礙：右鍵選單可用鍵盤操作（Shift+F10／選單鍵、方向鍵、Enter、Esc）、高對比主題、減少動態效果
- 介面收斂：狀態字母與線條圖示、提交類型只為 feat／fix／revert 上色、4px 間距與圓角一致

## 工程與發佈

| # | 項目 | 說明 |
|---|---|---|
| 5.2 | CI | ✅ GitHub Actions：typecheck、測試、打包（Windows／Linux）；推 tag 自動發佈到 GitHub Release、Marketplace 與 Open VSX |
| 5.3 | ✅ 整合測試 | `npm run test:ui`：Playwright 操作真實 webview＋真實 git（VS Code API 模擬）；`npm run test:vscode`：真實 VS Code（`@vscode/test-electron`）中的 diff、指令、檔案監看、內建 Git 整合。CI 在 Windows、Linux 與最低支援版本 1.90.0 全數通過 |
| 5.4 | ✅ 大型 repo 效能 | `npm run bench:vscode` 在真實 VS Code 量測 10 萬 commit。Windows 實測（VS Code 1.144）：全部載入 5 萬筆約 1 秒；首屏 0.6 秒（有 commit-graph 0.1 秒）；單一檔案路徑篩選 1.2 秒（有 commit-graph 0.2 秒）。不主動提示，提供「最佳化儲存庫」指令寫入 commit-graph，README 說明 |

---

## 尚未完成

| # | 項目 | 說明 |
|---|---|---|
| 5.5 | 第一次發佈 | 建立兩個商店的帳號，手動發佈第一個版本，再登記免金鑰發佈。步驟見 [CONTRIBUTING.zh-TW.md](../CONTRIBUTING.zh-TW.md#發佈新版本) |
