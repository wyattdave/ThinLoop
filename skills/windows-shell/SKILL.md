---
name: windows-shell
description: Use when a Windows Git Bash command fails with path mangling, quoting errors, encoding issues, or when invoking PowerShell (pwsh.exe) from Git Bash.
---

# Windows Git Bash & PowerShell Gotchas

- **Prevent MSYS2 path mangling:** Prefix native Windows CLIs that take `/flag` or `/api/path` arguments with `MSYS_NO_PATHCONV=1` (e.g., `MSYS_NO_PATHCONV=1 gh api /repos/owner/repo`).
- **Paths:** Prefer forward slashes (`C:/path/to/file`). When passing a Git Bash path to a native Windows executable, convert it first with `cygpath -w /c/path`.
- **Calling PowerShell cleanly:** Never nest double quotes with `$` variables inside `pwsh.exe -Command "..."`. Use single quotes or a quoted heredoc:
  ```bash
  pwsh.exe -NoProfile -Command - <<'EOF'
  Get-Service | Where-Object Status -eq 'Running'
  EOF
  ```
