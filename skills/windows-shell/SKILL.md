---
name: windows-shell
description: Use when a Windows Git Bash command fails with path mangling, quoting errors, encoding issues, or when invoking PowerShell (powershell.exe or pwsh.exe) from Git Bash.
---

# Windows Git Bash & PowerShell Gotchas

- **Prevent MSYS2 path mangling:** Prefix native Windows CLIs that take `/flag` or `/api/path` arguments with `MSYS_NO_PATHCONV=1` (e.g., `MSYS_NO_PATHCONV=1 gh api /repos/owner/repo`).
- **Paths:** Prefer forward slashes (`C:/path/to/file`). When passing a Git Bash path to a native Windows executable, convert it first with `cygpath -w /c/path`.
- **Calling PowerShell cleanly:** Prefer `powershell.exe` (always present on Windows) unless you know `pwsh.exe` (PowerShell 7) is on PATH. Never nest double quotes with `---
name: windows-shell
description: Use when a Windows Git Bash command fails with path mangling, quoting errors, encoding issues, or when invoking PowerShell (powershell.exe or pwsh.exe) from Git Bash.
---

# Windows Git Bash & PowerShell Gotchas

- **Prevent MSYS2 path mangling:** Prefix native Windows CLIs that take `/flag` or `/api/path` arguments with `MSYS_NO_PATHCONV=1` (e.g., `MSYS_NO_PATHCONV=1 gh api /repos/owner/repo`).
- **Paths:** Prefer forward slashes (`C:/path/to/file`). When passing a Git Bash path to a native Windows executable, convert it first with `cygpath -w /c/path`.
 variables inside `-Command "..."`. Use single quotes or a quoted heredoc:
  ```bash
  powershell.exe -NoProfile -Command - <<'EOF'
  Get-Service | Where-Object Status -eq 'Running'
  EOF
  ```
