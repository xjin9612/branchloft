<p align="center">
  <img src="media/icon.png" width="96" height="96" alt="Branchloft for Git">
</p>

<h1 align="center">Branchloft for Git</h1>

<p align="center"><strong>IntelliJ-style Git tool windows for VS Code, built for workspaces with many repositories.</strong></p>

<p align="center">
  <a href="https://github.com/xjin9612/branchloft/releases/latest"><img src="https://img.shields.io/github/v/release/xjin9612/branchloft" alt="Latest release"></a>
  <a href="https://github.com/xjin9612/branchloft/actions/workflows/ci.yml"><img src="https://github.com/xjin9612/branchloft/actions/workflows/ci.yml/badge.svg" alt="Tests"></a>
  <a href="https://github.com/xjin9612/branchloft/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="#privacy-and-security"><img src="https://img.shields.io/badge/data%20collected-none-brightgreen" alt="No data collected"></a>
</p>

<p align="center">English | <a href="https://github.com/xjin9612/branchloft/blob/main/README.zh-TW.md">繁體中文</a></p>

See every repository in your workspace in one Git log with a commit graph, filtered by branch, author, path or date. Commit only the files and hunks you check, and organize work in changelists. Shelve changes across several repositories at once, rebase interactively, and resolve conflicts in a three-way merge view.

![The Git log: Branches tree, a commit graph merging two repositories, and the changed files and details of the selected commit](docs/screenshots/en/1-log.png)

## Install

- **VS Code Marketplace**: search for *Branchloft for Git* in the Extensions view, or run `ext install xjin9612.branchloft` from Quick Open (`Ctrl+P`)
- **Open VSX** (VSCodium, Cursor and others): [xjin9612/branchloft](https://open-vsx.org/extension/xjin9612/branchloft)
- **VSIX**: download it from [Releases](https://github.com/xjin9612/branchloft/releases), then run *Extensions: Install from VSIX…*

Press `Alt+9` for the Git log or `Alt+0` for the Commit window, or use the *Git History* and *Commit* icons in the Activity Bar. Requires VS Code 1.90 or later and Git 2.34 or later. See the [changelog](CHANGELOG.md) for what's new.

## Highlights

### All your repositories in one log

Commits from every repository in the workspace are merged by time into one log, each with its own graph lanes and color strip. Branches with the same name across repositories become one entry: double-click `feature/login` to check it out in every repository that has it. The Paths filter narrows the log to some repositories or folders. Fetch, Pull and Push in the toolbars run on the repositories chosen there.

### Commit selected files or hunks

Check the files to commit, or pick single hunks of a file; clicking that file's checkbox afterwards switches back to the whole file. Group changes into changelists, commit to several repositories with one message, amend, sign off, or Commit and Push. Each repository commits separately, so one can fail while the others succeed. Unchecked files keep their staged changes. Checking a whole file commits the working copy and replaces its staged version without asking. Committing hunks preserves other staged changes in the same file.

![The Commit window with two changelists, one file partly selected, and the commit message box](docs/screenshots/en/2-commit.png)

### Shelve changes across repositories

Set the selected rows (not the checked files) aside without committing, from several repositories as one entry, and keep them in the working tree if you like. Later, unshelve all or some of the files into a changelist of your choice. Unshelved files leave the shelf unless you clear that option. Shelves are kept inside the repositories, not in the stash list, and can be exported to `.patch` files that `git apply` and IntelliJ understand. Submodule changes cannot be shelved; commit them instead.

![Unshelving: picking files from two repositories and the changelist to put them in](docs/screenshots/en/3-shelf.gif)

### Interactive rebase by dragging

Reorder commits by dragging them or with `Alt+↑↓`, and pick, reword, edit, squash, fixup or drop each one. Ranges that contain merge commits aren't supported. While a rebase, merge, cherry-pick or revert is in progress, a bar above the log offers Continue and Abort, plus Skip for rebase and cherry-pick.

![Dragging a commit to a new position in the interactive rebase tab, then squashing it](docs/screenshots/en/4-rebase.gif)

### Merge conflicts in a three-way view

The Conflicts tab lists every conflicted file with Accept Yours, Accept Theirs and Merge…. If one side deleted the file, accept one of the two. The Merge tab shows yours, an editable result and theirs side by side: ≫ and ≪ take a change, ✕ ignores it. Use them before you edit by hand, because they replace your edits in that change. For a submodule conflict, check out the version you want inside the submodule first.

![The three-way merge tab with one conflict resolved and one left](docs/screenshots/en/5-merge.png)

## More features

See [docs/FEATURES.md](docs/FEATURES.md) (Traditional Chinese).

- **Git log**: several tabs with their own filters, regex search, and sorting by date. Select several commits to see their combined changes, or to cherry-pick or revert them within one repository. Checkout, reset, new branch or tag, and push up to a commit are in the context menu.
- **Branches**: grouped by folder or repository, with favorites and ahead and behind counts. Create, rename, delete, merge, rebase, compare, update and push.
- **Commit window**: unversioned and ignored files, Rollback (discards staged changes too), adding files to `.gitignore`, skipping Git hooks, and a Stash tab with every repository's stashes.
- **Changed files**: double-click opens VS Code's diff, images included, with buttons to step through the files. Show Git History lists the commits that changed a file. Revert Selected Changes undoes a commit's selected files in the working tree, without committing.
- **Push**: a dialog lists what each repository will push. Force Push uses `--force-with-lease`.
- **Elsewhere in VS Code**: Git actions in the Explorer context menu, and a Git Blame toggle in the editor context menu (VS Code 1.96 or later). The Output panel's *Branchloft* channel logs write commands such as commit and push.

## Keyboard shortcuts

To change these, click the gear in the Git log's title bar → *Keyboard shortcuts*, or search VS Code's *Keyboard Shortcuts* for *Branchloft*. On macOS, use `Cmd` instead of `Ctrl`.

| Key | Where | Action |
|---|---|---|
| `Alt+9` | Anywhere | Show the Git log |
| `Alt+0` | Anywhere | Show the Commit window |
| `Ctrl+Alt+PageUp` / `Ctrl+Alt+PageDown` | Diff opened from Branchloft | Previous / next changed file |
| `F4` | Changed files in the Git log, Stash and Shelf | Open the file from the working tree |
| `Alt+F1` | Same as `F4` | Select In: Explorer view, system file manager, or terminal |

Common keys that are fixed:

| Key | Where | Action |
|---|---|---|
| `↑` `↓` `PageUp` `PageDown` `Home` `End` | Git log | Move the selection |
| `Shift+↑↓`, `Ctrl`/`Shift`+click, `Ctrl+A` | Git log | Select several commits |
| `Ctrl+C` | Git log | Copy the selected commit hashes |
| `Ctrl+F` | Git log | Focus the search box; `Esc` there clears the text filter |
| `Ctrl+G` | Git log | Go to a hash, branch or tag |
| `Shift+F10` or the Menu key | Git log, Branches, Commit window | Open the context menu |
| `Space` | Commit window | Check or uncheck the selected files |
| `Enter` | Changed files | Show the diff |
| `Ctrl+C` | Changed files, except in the Commit tab | Copy the file name (a folder: its path in the repository) |
| `Ctrl+Enter` | Commit message box | Commit |

## Settings

Change most settings from the gear in the Git log's or Commit window's title bar; changes apply right away.

| Setting | Default | Description |
|---|---|---|
| `branchloft.maxCommits` | `50000` | Maximum number of commits loaded (total across repositories, up to 200000) |
| `branchloft.autoRefresh` | `true` | Refresh when refs or HEAD change |
| `branchloft.defaultFavoriteBranches` | `["main", "master"]` | Favorite branches (local and remote) until the workspace has its own list; `[]` for none |
| `branchloft.scanDepth` | `3` | How many folder levels below each workspace folder are scanned for repositories |
| `branchloft.scanExclude` | `node_modules`, `target`, … | Folder names skipped while scanning |
| `branchloft.language` | `auto` | Language of the panel, dialogs and messages: `auto` (follow VS Code), `en`, `zh-tw` |
| `branchloft.issueLinks` | `[]` | Turn issue numbers in commit messages into links, e.g. `{ "pattern": "PROJ-(\\d+)", "url": "https://tracker.example.com/browse/PROJ-$1" }`. `$1`… are capture groups, `{repo}` is the repository's web URL. When empty, `#123` links to the issues page of the `origin` remote |

## Privacy and security

Branchloft for Git collects no data and has no telemetry. It runs the `git` command line on your computer, and only git connects to the network, when you run a remote operation such as fetch, pull or push. Issue links open only when you click them.

It needs a trusted workspace: a repository's Git configuration and hooks can run any command, so the extension stays off in Restricted Mode. Actions that can lose work ask first: hard reset, force push, discarding changes, and deleting a remote or unmerged branch.

## FAQ

**Does it replace VS Code's Source Control?**<br>
No, use both. The Commit window commits what you check there, not what you staged in Source Control.

**Where are shelves kept? Are they pushed?**<br>
Each repository keeps its part of a shelf under `refs/branchloft/shelf/`. A normal `git push` doesn't push them, and they don't show up in `git stash list`. Use *Export Patch…* to move a shelf to another computer; the patch doesn't record which changes were staged.

**The log is slow in a very large repository.**<br>
Run *Branchloft: Optimize Repository (speed up history)* from the Command Palette. It writes Git's commit-graph file to speed up loading and path filters. It changes no commits or working files, and isn't pushed.

**Can I use it with repositories in WSL?**<br>
Yes. Open the folder with VS Code's [WSL extension](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-wsl) (*WSL: Reopen Folder in WSL* in the Command Palette, or `code .` in a WSL terminal) and install Branchloft in WSL. If you open `\\wsl.localhost\…` directly from Windows, Git for Windows refuses to read the repository or is very slow.

**Some of my repositories don't show up.**<br>
Raise `branchloft.scanDepth`, check `branchloft.scanExclude`, or add the folder to the workspace.

## Contributing

Report bugs and ideas in [issues](https://github.com/xjin9612/branchloft/issues). To build, test or release, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

Inspired by the Git tool window in IntelliJ IDEA. Not affiliated with or endorsed by JetBrains.
