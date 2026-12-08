#!/usr/bin/env node
/**
 * Offline acceptance check for the source-map relocation fix.
 *
 * Run from the repository root (or anywhere — paths are derived from this
 * file's location):
 *
 *   node scripts/verify-sourcemaps.mjs
 *
 * It must be run after `pnpm build:app` (or `pnpm build:app:docker`) has
 * completed. It needs no network access and no third-party dependencies;
 * it exits non-zero if any of the following does not hold:
 *
 *   - excalidraw-app/build contains no .map files and no sourceMappingURL
 *     directives / inline maps in its JS and CSS;
 *   - every JS file under build has a matching map in the directory that
 *     .github/workflows/sentry-production.yml uploads, and the uploaded JS
 *     copies are linked to those maps;
 *   - the maps are valid Source Map v3 documents whose mappings resolve to
 *     real files and lines under packages/ and excalidraw-app/;
 *   - the service worker precache manifest matches the pre-fix baseline
 *     snapshot and every listed file exists in build;
 *   - the first-screen entry JS is within +1 KB of the pre-fix baseline.
 *
 * The same logic is available as `node scripts/sentry-sourcemaps.mjs verify`.
 */

import { verify } from "./sentry-sourcemaps.mjs";

verify().then((exitCode) => {
  process.exit(exitCode);
});
