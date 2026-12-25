# BroPlus (Android)

A standalone vulnerability scanner for **authorized** testing — the Android companion to BroPlus's
desktop scanner. It is a tool, not a browser: no tabs, no sync, just the scan engine.

## What it does
Point it at a URL you are authorized to test, tick **I'm authorized**, and:
- **Scan** — passive checks (security headers, cookies, mixed content, version/error leaks) plus
  outdated-JavaScript-library detection.
- **Active probe** — sends benign test inputs to the URL's parameters and GET forms to confirm
  reflected XSS, SQL errors and open redirects.
- **Crawl** — follow an in-scope site's links (robots-aware, page/depth capped) and scan each page.

Active requests are refused unless the target host is **authorized** and in scope.

## How it's built
The detection engine is the **same TypeScript** the desktop uses (`src/plugins/scanner`), bundled to
`app/src/main/assets/scanner.js` and run in a headless WebView. Kotlin does the HTTP with OkHttp
(no WebView CORS limits) and the UI is Jetpack Compose. Not ported from desktop: the MITM proxy
capture and the optional nuclei runner (desktop only).

## Build
```
# from the repo root: produce the engine bundle the app ships
npm run build:scanner-assets
# then build the APK
cd scanner-android && ./gradlew assembleDebug
```
`./gradlew testDebugUnitTest` runs the engine against a planted server (needs Node on PATH).

Not a Play-Store app; sideload the APK. Use it only on systems you own or are authorized to test.
