---
name: playwright
description: Use when the user asks to automate a browser, scrape a page, test a local web app, take screenshots, or interact with a live website using Playwright.
---

# Playwright via Git Bash (Zero-MCP)

- **Check availability first:** Run `node -e "import('playwright').then(() => console.log('ok')).catch(() => console.log('missing'))"` (or `npx playwright --version`). If missing, ask permission to install locally (`npm i -D playwright && npx playwright install chromium`).
- **Batch actions in a temporary script:** Instead of step-by-step tool calls, write a short one-off script (`tmp-pw.mjs`), run it with `node tmp-pw.mjs`, and delete it when done (`rm -f tmp-pw.mjs`).
- **Always run headless & clean up:** Launch Chromium headless and always wrap actions in `try / finally` so browser processes never hang on Windows:
  ```js
  import { chromium } from 'playwright';

  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:4321', { waitUntil: 'networkidle' });
    // perform assertions, extract text, or save screenshot to ./tmp-shot.png
  } finally {
    await browser.close();
  }
  ```
