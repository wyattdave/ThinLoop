---
name: web-search
description: Use when the user asks to research a topic online, search the web, read documentation, or summarize a URL.
---

# Web Research via Git Bash (Zero-MCP)

Use the lightest method that works before falling back to a headless browser. Never run raw `curl https://...` on web pages—it dumps noisy HTML and wastes context.

## 1. Read a Specific URL (Default — No Key Required)
Prefix any URL with `[https://r.jina.ai/](https://r.jina.ai/)` (anonymously capped at ~20 RPM; optional `Authorization: Bearer $JINA_API_KEY` raises limits) to get clean Markdown:

```bash
curl -s "https://r.jina.ai/https://example.com" \
  -H "X-Respond-With: markdown" \
  -H "X-Max-Tokens: 4000" \
  -H "X-Target-Selector: article, main"
```

- **Save tokens:** Use `X-Max-Tokens: 4000` (truncates cleanly at N tokens; minimum 500) rather than `X-Token-Budget` (which *rejects* the whole request if the page is too big).
- **Strip clutter:** Add `-H "X-Remove-Selector: nav, footer, aside, .sidebar"` or `-H "X-Retain-Images: none"` when needed.
- **JS-heavy pages:** If the first read comes back thin, add `-H "X-Engine: browser"` and `-H "X-Wait-For-Selector: main"`.

## 2. Search the Web (`s.jina.ai`)
Jina's search endpoint returns the top 5 results already converted to Markdown, **but requires a Jina API key** (`JINA_API_KEY`):

```bash
curl -s "https://s.jina.ai/?q=your+search+query+here" \
  -H "Authorization: Bearer $JINA_API_KEY"
```

- For quick snippets without burning extra tokens reading full pages, add `-H "X-Respond-With: no-content"`.
- Filter domains with `&site=github.com` (repeatable).
- If `$JINA_API_KEY` is not set in the environment (or `auth.json`), let the user know `s.jina.ai` needs a free Jina key—or fall back to searching via the `playwright` skill.

## 3. Fallback for Blocked / Interactive Sites
If Jina returns empty content, a bot check, or a login wall, switch to the `playwright` skill and fetch the rendered DOM in headless Chromium. Always cite the final source URLs in your answer.
