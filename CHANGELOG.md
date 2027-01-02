# Changelog

## 1.0.0

First release.

### Git log
- One commit graph for every repository in the workspace, with filters for text or hash, branch, user, path and date, and several log tabs that keep their own filters
- Commit actions: checkout, new branch or tag, cherry-pick, revert, reset, compare with local, push up to a commit
- Sort by branch or by date, and go to a hash, branch or tag (`Ctrl+G`)
- Interactive rebase in an editor tab: reorder by dragging, reword, edit, squash, fixup or drop
- Long runs of branch commits can be collapsed, and issue numbers in commit messages become links

### Branches
- Branches tree in the log or the side bar, grouped by directory or repository, with ahead and behind counts and favorites
- Create, rename, delete, merge, rebase, compare, update and push

### Commit window
- Commits the files and hunks you check across several repositories while preserving staged changes in unchecked files
- Changelists, Amend, Sign-Off, Skip Git Hooks, Commit and Push…, Rollback
- Stash tab with the stashes of every repository

### Shelf
- Shelve files or selected hunks from several repositories as one entry, and unshelve all or part of it
- Export and import standard `.patch` files

### Merge conflicts
- Conflict list and a three-way merge tab for merge, rebase, cherry-pick, unstash and unshelve

### Changed files
- Tree or flat list with native VS Code diffs (images included), Open File (`F4`), Select In… (`Alt+F1`), copy actions, and Revert Selected Changes, which undoes the selected files of a commit in the working tree
- Step through the files or pick one from a list in the diff's title bar, for diffs opened from the log, the Commit window, stashes, shelves and the Push dialog
- Show Git History of a file in a commit

### Sync
- Fetch, Pull, and a Push dialog with Force Push (with lease)

### Other
- Runs in WSL with VS Code's WSL extension, and offers to reopen a WSL folder there when it was opened from Windows
- Git console, *Optimize Repository* for large repositories, and Git actions in the Explorer context menu
- English and Traditional Chinese interface
