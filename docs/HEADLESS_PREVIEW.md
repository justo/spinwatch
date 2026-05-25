# Headless Browser Preview

How to screenshot any standalone or local HTML design file from WSL using the Windows Chrome install.

## Why this approach

Playwright's bundled Chromium requires system libraries (`libnspr4`, `libnss3`, etc.) that need `sudo apt install` to work in WSL. Windows Chrome is already installed and accessible from WSL via `/mnt/c/...`, so it's simpler.

## Steps

### 1. Convert the WSL path to a Windows UNC path

```bash
wslpath -w "/path/to/your/file.html"
# → \\wsl.localhost\Ubuntu-24.04\path\to\your\file.html
```

### 2. Run Chrome headless and write the screenshot to Windows temp

```bash
"/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --headless=new \
  --screenshot='C:\Users\user\AppData\Local\Temp\preview.png' \
  --window-size=1200,900 \
  --virtual-time-budget=4000 \
  --run-all-compositor-stages-before-draw \
  "file://\\wsl.localhost\Ubuntu-24.04\path\to\your\file.html"
```

- `--virtual-time-budget=4000` gives JS/React 4 seconds of virtual time to render before the screenshot fires. Increase for heavy pages.
- `--run-all-compositor-stages-before-draw` ensures animations and CSS transitions are flushed.
- `--window-size=WxH` controls the viewport. Use a taller value to capture more content.

### 3. Copy the screenshot into Linux and view it

```bash
cp "/mnt/c/Users/user/AppData/Local/Temp/preview.png" /tmp/preview.png
```

Then use the Claude Code `Read` tool on `/tmp/preview.png` to view it inline.

## Quick one-liner

```bash
FILE="/home/user/repositories/spinwatch/design/Drive State Variations.standalone.html" && \
WIN=$(wslpath -w "$FILE") && \
"/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" \
  --headless=new \
  --screenshot='C:\Users\user\AppData\Local\Temp\sw-preview.png' \
  --window-size=1200,900 \
  --virtual-time-budget=4000 \
  --run-all-compositor-stages-before-draw \
  "file://$WIN" && \
cp "/mnt/c/Users/user/AppData/Local/Temp/sw-preview.png" /tmp/sw-preview.png
```

## Notes

- The standalone `.html` file (with all scripts inlined) works best — no network requests means no missing CDN assets.
- The non-standalone version (`SpinWatch Design System/Drive State Variations.html`) loads React from unpkg and references sibling `.jsx` files, so `file://` protocol will block those cross-origin requests. Use `--allow-file-access-from-files` if you need to use it:
  ```bash
  --allow-file-access-from-files
  ```
- Paths with spaces work fine when passed as `"file://$WIN"` (the shell expands before Chrome sees it).
