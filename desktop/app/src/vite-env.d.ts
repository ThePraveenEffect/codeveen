/// <reference types="vite/client" />

/**
 * Build-time constant injected by `define` in vite.config.ts, read from
 * package.json. Displayed in the status bar so the UI cannot claim a version
 * the build is not.
 */
declare const __APP_VERSION__: string;
