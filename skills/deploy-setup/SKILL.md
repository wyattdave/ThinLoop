---
name: deploy-setup
description: One-time check for Cloudflare (wrangler) and GitHub (gh) CLIs and authentication when deploying or pushing code.
mode: once
---

# Deployment CLI Check (One-Shot)

Check which deployment tools are already available inside Git Bash before running any install commands:
- **Cloudflare (`wrangler`):** Run `npx wrangler --version`. If missing, ask permission to add it locally (`npm i -D wrangler`). Check auth with `npx wrangler whoami`; if logged out, offer to run `npx wrangler login`.
- **GitHub (`gh`):** Run `command -v gh && gh --version`. If missing, ask permission to install via `winget install GitHub.cli`. Check auth with `gh auth status`; if logged out, offer to run `gh auth login`.
- Always report what is already ready vs. what needs attention, and ask before installing anything or modifying auth state.
