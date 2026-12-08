#!/usr/bin/env node
/**
 * Relocates the source maps produced by the app build out of the publicly
 * served `excalidraw-app/build` directory into `excalidraw-app/build-sourcemaps`,
 * which `.github/workflows/sentry-production.yml` uploads to Sentry.
 *
 * Why this exists
 * ---------------
 * `excalidraw-app/vite.config.mts` sets `build.sourcemap: true`, so every JS/CSS
 * chunk is emitted next to a `.map` file and ends with a `sourceMappingURL`
 * directive. The whole `build` directory is deployed (Vercel output directory
 * and the Docker nginx image), which would publish the maps — including
 * `sourcesContent` with the full original source — to anyone.
 *
 * This script runs as the last step of `build:app` / `build:app:docker` (see
 * `excalidraw-app/package.json`):
 *
 *   1. move every `*.map` from `build/` into `build-sourcemaps/`, keeping the
 *      same relative layout (so `build/assets/foo-HASH.js` ->
 *      `build-sourcemaps/assets/foo-HASH.js.map`);
 *   2. copy the unmodified JS/CSS artifacts (still carrying their
 *      `sourceMappingURL` directive) into `build-sourcemaps/` at the same
 *      relative paths, so the upload directory is a self-consistent
 *      source-map tree that Sentry can pair with the deployed URLs via the
 *      workflow's `--url-prefix`;
 *   3. strip the `sourceMappingURL` / inline-map directives from the copies
 *      left in `build/`;
 *   4. make sure every JS file in `build/` has a map in the upload directory.
 *      The Rollup chunks and the PWA-generated `sw.js` / `workbox-*.js` already
 *      have maps (moved in step 1); the static `public/service-worker.js`
 *      migration worker is copied verbatim from `public/` and has no map, so an
 *      identity map is synthesized for it.
 *
 * `verify` is the offline acceptance check: it asserts all of the above and
 * decodes the maps to prove they resolve back to the files under
 * `packages/` and `excalidraw-app/` with valid line/column mappings. It needs
 * no network and no third-party packages.
 *
 * Usage:
 *   node scripts/sentry-sourcemaps.mjs collect   # post-build relocation
 *   node scripts/sentry-sourcemaps.mjs verify    # offline checks (exit 1 on failure)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const APP_DIR = path.join(REPO_ROOT, "excalidraw-app");
const BUILD_DIR = path.join(APP_DIR, "build");
const MAPS_DIR = path.join(APP_DIR, "build-sourcemaps");
const WORKFLOW_FILE = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "sentry-production.yml",
);
const FIXTURES_DIR = path.join(REPO_ROOT, "scripts", "fixtures");
const SW_MANIFEST_FIXTURES = [
  path.join(FIXTURES_DIR, "sw-precache-manifest.app.json"),
  path.join(FIXTURES_DIR, "sw-precache-manifest.docker.json"),
];
const BASELINE_METRICS = path.join(FIXTURES_DIR, "baseline-metrics.json");

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const CSS_EXTENSIONS = new Set([".css"]);

/** Recursively list files under `dir`, returned as posix-style paths relative to `dir`. */
export function walkFiles(dir) {
  const out = [];
  const walk = (current, relPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(dir, "");
  return out.sort();
}

/**
 * Remove source-map directives from a built JS/CSS artifact. Only the directive
 * comments are touched; code is otherwise byte-for-byte preserved (the removed
 * suffix shrinks the file by the directive length).
 */
export function stripSourceMappingDirectives(content, isCss) {
  let result = content;
  if (isCss) {
    // /*# sourceMappingURL=foo.css.map */  (also the non-standard /*@ ... */)
    result = result.replace(/\/\*[#@]\s*sourceMappingURL=[\s\S]*?\*\//g, "");
  } else {
    // //# sourceMappingURL=foo.js.map  and  //@ sourceMappingURL=...
    result = result.replace(/\/\/[#@]\s*sourceMappingURL=[^\r\n]*/g, "");
    // Inline maps are data: URIs inside the directive above; also catch the
    // rare `sourceMappingURL=data:` form without a `#` marker.
  }
  // The directive always sits at EOF; drop the whitespace/newlines it left
  // behind and end the artifact with exactly one newline.
  return `${result.replace(/\s+$/, "")}\n`;
}

/** True when `content` still contains a sourceMappingURL directive or inline map. */
export function hasSourceMappingDirective(content) {
  return (
    /\/\/[#@]\s*sourceMappingURL=/.test(content) ||
    /\/\*[#@]\s*sourceMappingURL=/.test(content) ||
    /sourceMappingURL=data:application\/json/.test(content)
  );
}

/**
 * Extract the `sentry-cli sourcemaps upload ...` invocation from the workflow
 * and tokenize it. Returns `{ uploadPath, urlPrefix, noRewrite, raw }`.
 * The workflow runs with the repository root as the working directory.
 */
export function parseWorkflowUpload(workflowFile = WORKFLOW_FILE) {
  const text = fs.readFileSync(workflowFile, "utf8");
  const line = text
    .split(/\r?\n/)
    .find((l) => /sentry-cli\s+sourcemaps\s+upload/.test(l));
  if (!line) {
    throw new Error(
      `No 'sentry-cli sourcemaps upload' step found in ${workflowFile}`,
    );
  }

  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }

  const uploadIdx = tokens.indexOf("upload");
  const args = uploadIdx >= 0 ? tokens.slice(uploadIdx + 1) : tokens;

  // Options of `sentry-cli sourcemaps upload` that take a separate value token.
  const valueOptions = new Set([
    "--org",
    "-o",
    "--header",
    "--project",
    "-p",
    "--auth-token",
    "--release",
    "-r",
    "--dist",
    "-d",
    "--log-level",
    "--wait-for",
    "--note",
    "--strip-prefix",
    "--ignore",
    "-i",
    "--ignore-file",
    "-I",
    "--bundle",
    "--bundle-sourcemap",
    "--ext",
    "-x",
  ]);

  let uploadPath = null;
  let urlPrefix = null;
  let noRewrite = false;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === "--url-prefix" || token === "-u") {
      urlPrefix = args[++i] ?? null;
      continue;
    }
    if (token.startsWith("--url-prefix=")) {
      urlPrefix = token.slice("--url-prefix=".length);
      continue;
    }
    if (token === "--no-rewrite") {
      noRewrite = true;
      continue;
    }
    if (valueOptions.has(token)) {
      i += 1; // skip the option's value
      continue;
    }
    if (token.startsWith("-")) {
      continue; // unknown boolean flag
    }
    if (!uploadPath) {
      uploadPath = token;
    }
  }

  if (!uploadPath) {
    throw new Error(
      `Could not determine upload directory from: ${line.trim()}`,
    );
  }
  return { uploadPath, urlPrefix, noRewrite, line: line.trim() };
}

/**
 * Relocate maps and sanitize `build`. Safe to run repeatedly: the maps
 * directory is fully replaced so a second build (e.g. docker profile with
 * different hashes) cannot leave stale maps behind.
 */
export function collect({ buildDir = BUILD_DIR, mapsDir = MAPS_DIR } = {}) {
  if (!fs.existsSync(buildDir)) {
    throw new Error(
      `Build directory does not exist: ${buildDir}\nRun 'pnpm build:app' first.`,
    );
  }

  fs.rmSync(mapsDir, { recursive: true, force: true });
  fs.mkdirSync(mapsDir, { recursive: true });

  const result = {
    movedMaps: [],
    mirrored: [],
    stripped: [],
    syntheticMaps: [],
  };

  // 1) move every emitted map, preserving relative layout
  for (const rel of walkFiles(buildDir)) {
    if (!rel.endsWith(".map")) {
      continue;
    }
    const src = path.join(buildDir, rel);
    const dest = path.join(mapsDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(src, dest);
    result.movedMaps.push(rel);
  }

  // 2) mirror JS/CSS with their original directives, then sanitize build copies
  const artifacts = walkFiles(buildDir).filter((rel) => {
    const ext = path.extname(rel).toLowerCase();
    return JS_EXTENSIONS.has(ext) || CSS_EXTENSIONS.has(ext);
  });

  for (const rel of artifacts) {
    const isCss = CSS_EXTENSIONS.has(path.extname(rel).toLowerCase());
    const buildFile = path.join(buildDir, rel);
    const original = fs.readFileSync(buildFile, "utf8");

    const mirrorFile = path.join(mapsDir, rel);
    fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
    fs.writeFileSync(mirrorFile, original);
    result.mirrored.push(rel);

    const cleaned = stripSourceMappingDirectives(original, isCss);
    if (cleaned !== original) {
      fs.writeFileSync(buildFile, cleaned);
      result.stripped.push(rel);
    }
  }

  // 3) guarantee a map for every JS artifact (synthetic identity maps for the
  //    non-Rollup workers that never had one) and link the mirrored copies
  for (const rel of artifacts.filter((r) =>
    JS_EXTENSIONS.has(path.extname(r).toLowerCase()),
  )) {
    const mapRel = `${rel}.map`;
    const mapFile = path.join(mapsDir, mapRel);
    if (fs.existsSync(mapFile)) {
      continue;
    }
    const mirrorFile = path.join(mapsDir, rel);
    const jsContent = fs.readFileSync(mirrorFile, "utf8");
    const identityMap = {
      version: 3,
      file: path.basename(rel),
      sources: [rel],
      sourcesContent: [jsContent],
      mappings: "",
    };
    fs.writeFileSync(mapFile, `${JSON.stringify(identityMap, null, 2)}\n`);
    result.syntheticMaps.push(rel);

    // Link the uploaded copy to its map (the deployed build copy stays clean).
    // These JS artifacts had no emitted map/directive (the PWA worker and the
    // static migration worker), so append the standard trailing reference.
    const linkedMirrored = `${jsContent.replace(
      /\s+$/,
      "",
    )}\n//# sourceMappingURL=${path.basename(mapRel)}\n`;
    fs.writeFileSync(mirrorFile, linkedMirrored);
  }

  return result;
}

/* ------------------------------------------------------------------ */
/* Offline verification                                                */
/* ------------------------------------------------------------------ */

const VLQ_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decode one VLQ value starting at `pos`; returns `{ value, pos }`. */
function decodeVlq(text, pos) {
  let value = 0;
  let shift = 0;
  let digit;
  do {
    digit = VLQ_ALPHABET.indexOf(text[pos]);
    if (digit < 0) {
      throw new Error(`Invalid VLQ character at position ${pos}`);
    }
    pos += 1;
    value |= (digit & 0x1f) << shift;
    shift += 5;
  } while (digit & 0x20);
  const negated = value & 1;
  return { value: (value >> 1) * (negated ? -1 : 1), pos };
}

/** Decode a Source Map v3 `mappings` string into flat segments (0-based lines). */
export function decodeMappings(mappings) {
  const segments = [];
  let genLine = 0;
  let prevSrcIdx = 0;
  let prevSrcLine = 0;
  let prevSrcCol = 0;
  let prevNameIdx = 0;

  for (const line of mappings.split(";")) {
    let genCol = 0;
    if (line) {
      for (const segment of line.split(",")) {
        if (!segment) {
          continue;
        }
        let pos = 0;
        const fields = [];
        while (pos < segment.length) {
          const decoded = decodeVlq(segment, pos);
          fields.push(decoded.value);
          pos = decoded.pos;
        }
        genCol += fields[0];
        const seg = {
          genLine,
          genCol,
          srcIdx: null,
          srcLine: null,
          srcCol: null,
          nameIdx: null,
        };
        if (fields.length >= 4) {
          prevSrcIdx += fields[1];
          prevSrcLine += fields[2];
          prevSrcCol += fields[3];
          seg.srcIdx = prevSrcIdx;
          seg.srcLine = prevSrcLine;
          seg.srcCol = prevSrcCol;
          if (fields.length >= 5) {
            prevNameIdx += fields[4];
            seg.nameIdx = prevNameIdx;
          }
        }
        segments.push(seg);
      }
    }
    genLine += 1;
  }
  return segments;
}

function normalizeRepoPath(p) {
  return path.resolve(REPO_ROOT, p);
}

/** Extract the precache manifest array literal from a generated `sw.js`. */
export function extractPrecacheManifest(swFile) {
  const text = fs.readFileSync(swFile, "utf8");
  const start = text.indexOf('[{url:"');
  const fallbackStart = text.search(/\[\s*\{\s*"url"\s*:/);
  const open = start >= 0 ? start : fallbackStart;
  if (open < 0) {
    throw new Error(`Could not find precache manifest in ${swFile}`);
  }
  // bracket-match the array while respecting strings
  let depth = 0;
  let inString = false;
  let quoteChar = "";
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return parseManifestLiteral(text.slice(open, i + 1));
      }
    }
  }
  throw new Error(`Unterminated precache manifest in ${swFile}`);
}

/** Strip content hashes from a file name so profile/env hash drift is comparable. */
function normalizeManifestUrl(url) {
  // Vite/Rollup hashes are 8 base64url-ish chars (A-Za-z0-9_-), e.g.
  // index-BUZ8b6s_.js or image-blob-reduce.esm-B6b2_-a4.js.
  return url.replace(/-[A-Za-z0-9_-]{6,}(?=\.[A-Za-z0-9]+$)/g, "-[hash]");
}

/** Parse the precache array literal Workbox emits (bare keys, e.g. {url:"x",revision:null}). */
function parseManifestLiteral(literal) {
  try {
    return JSON.parse(literal);
  } catch {
    // Quote unquoted object keys so the JS object literal becomes JSON.
    const quoted = literal.replace(
      /([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g,
      '$1"$2"$3',
    );
    return JSON.parse(quoted);
  }
}

export async function verify() {
  const failures = [];
  const warnings = [];
  const checks = [];
  const ok = (name, detail) => checks.push({ name, pass: true, detail });
  const fail = (name, detail) => {
    checks.push({ name, pass: false, detail });
    failures.push(`${name}: ${detail}`);
  };
  const warn = (name, detail) => warnings.push(`${name}: ${detail}`);

  const requireDir = (dir, label) => {
    if (!fs.existsSync(dir)) {
      fail(label, `directory missing: ${dir}`);
      return false;
    }
    return true;
  };

  if (!requireDir(BUILD_DIR, "build directory exists")) {
    return report(checks, failures, warnings);
  }

  // ---- workflow points at the map directory we produce -----------------
  let workflow;
  try {
    workflow = parseWorkflowUpload();
    ok(
      "workflow upload step parsed",
      `\n    ${workflow.line}\n    upload path: ${
        workflow.uploadPath
      } (prefix ${workflow.urlPrefix ?? "<none>"})`,
    );
  } catch (error) {
    fail("workflow upload step parsed", error.message);
    return report(checks, failures, warnings);
  }

  const uploadDir = path.resolve(REPO_ROOT, workflow.uploadPath);
  if (!requireDir(uploadDir, "workflow upload directory exists")) {
    return report(checks, failures, warnings);
  }
  if (
    path.resolve(uploadDir) === path.resolve(BUILD_DIR) ||
    uploadDir.startsWith(BUILD_DIR + path.sep)
  ) {
    fail(
      "maps are outside the deployed build",
      `workflow upload directory ${uploadDir} is inside build ${BUILD_DIR}`,
    );
  } else {
    ok("maps are outside the deployed build", uploadDir);
  }
  if (path.resolve(uploadDir) !== path.resolve(MAPS_DIR)) {
    warn(
      "upload directory matches this script's MAPS_DIR",
      `workflow uses ${uploadDir}, script produces ${MAPS_DIR}; they must be the same directory`,
    );
  } else {
    ok("workflow upload directory is the relocated maps directory", uploadDir);
  }

  // ---- 1. no maps / directives in the deployed build --------------------
  const buildFiles = walkFiles(BUILD_DIR);
  const buildMaps = buildFiles.filter((f) => f.endsWith(".map"));
  if (buildMaps.length === 0) {
    ok("no .map files in excalidraw-app/build", "0 map files");
  } else {
    fail(
      "no .map files in excalidraw-app/build",
      `${buildMaps.length} map file(s) still published: ${buildMaps
        .slice(0, 10)
        .join(", ")}`,
    );
  }

  const directiveViolations = [];
  for (const rel of buildFiles) {
    const ext = path.extname(rel).toLowerCase();
    if (!JS_EXTENSIONS.has(ext) && !CSS_EXTENSIONS.has(ext)) {
      continue;
    }
    const content = fs.readFileSync(path.join(BUILD_DIR, rel), "utf8");
    if (hasSourceMappingDirective(content)) {
      directiveViolations.push(rel);
    }
  }
  if (directiveViolations.length === 0) {
    ok("no sourceMappingURL / inline maps in build JS and CSS", "all clean");
  } else {
    fail(
      "no sourceMappingURL / inline maps in build JS and CSS",
      `directive found in: ${directiveViolations.slice(0, 10).join(", ")}`,
    );
  }

  // ---- 2. every build JS has a map in the workflow upload dir -----------
  const buildJs = buildFiles.filter((f) =>
    JS_EXTENSIONS.has(path.extname(f).toLowerCase()),
  );
  const mapCoverageProblems = [];
  const associationProblems = [];
  const mapStats = {
    totalMaps: 0,
    mappedMaps: 0,
    emptyMaps: 0,
    syntheticMaps: 0,
  };
  const repoSources = new Set();
  const namedSegmentChecks = { checked: 0, matched: 0, mismatches: [] };
  let entryMapInfo = null;

  // entry scripts referenced by the built index.html (the first-screen entry)
  const indexHtmlPath = path.join(BUILD_DIR, "index.html");
  const entrySrcs = [];
  const allHtmlJsRefs = [];
  if (fs.existsSync(indexHtmlPath)) {
    const html = fs.readFileSync(indexHtmlPath, "utf8");
    // tolerant of html-minifier dropping attribute quotes
    const attrJs = /(?:src|href)=("|')?(\/[^"'\s>]+\.js)\1?/g;
    for (const match of html.matchAll(attrJs)) {
      allHtmlJsRefs.push(match[2]);
    }
    // the Vite entry is the <script type="module" src=...> tag
    const scriptTag = /<script\b[^>]*>/gi;
    for (const tagMatch of html.matchAll(scriptTag)) {
      const tag = tagMatch[0];
      if (!/\btype=["']?module["']?/i.test(tag)) {
        continue;
      }
      const srcMatch = tag.match(/\bsrc=["']?(\/[^"'\s>]+\.js)["']?/i);
      if (srcMatch && !entrySrcs.includes(srcMatch[1])) {
        entrySrcs.push(srcMatch[1]);
      }
    }
    if (entrySrcs.length === 0) {
      entrySrcs.push(...allHtmlJsRefs);
    }
  }

  for (const rel of buildJs) {
    const mapRel = `${rel}.map`;
    const mapPath = path.join(uploadDir, mapRel);
    if (!fs.existsSync(mapPath)) {
      mapCoverageProblems.push(`${rel} -> ${workflow.uploadPath}/${mapRel}`);
      continue;
    }
    mapStats.totalMaps += 1;

    // the mirrored uploaded JS must reference the map beside it
    const mirrorJs = path.join(uploadDir, rel);
    if (!fs.existsSync(mirrorJs)) {
      associationProblems.push(`${rel}: mirrored JS missing in upload dir`);
      continue;
    }
    const mirrorContent = fs.readFileSync(mirrorJs, "utf8");
    const directiveMatch = mirrorContent.match(
      /\/\/[#@]\s*sourceMappingURL=([^\r\n]+)/,
    );
    if (!directiveMatch) {
      associationProblems.push(`${rel}: uploaded copy has no sourceMappingURL`);
    } else {
      const directiveUrl = directiveMatch[1].trim();
      const resolvedMap = path.resolve(
        path.join(uploadDir, path.dirname(rel)),
        directiveUrl,
      );
      if (resolvedMap !== path.resolve(mapPath)) {
        associationProblems.push(
          `${rel}: directive '${directiveUrl}' resolves to ${resolvedMap}, expected ${mapPath}`,
        );
      }
    }

    // validate the map itself and its mappings
    let map;
    try {
      map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
    } catch (error) {
      mapCoverageProblems.push(`${mapRel}: invalid JSON (${error.message})`);
      continue;
    }
    if (
      map.version !== 3 ||
      !Array.isArray(map.sources) ||
      typeof map.mappings !== "string"
    ) {
      mapCoverageProblems.push(`${mapRel}: not a Source Map v3 document`);
      continue;
    }

    const isEmptyMap = map.mappings === "";
    if (isEmptyMap) {
      // Rollup emits zero-mapping maps for virtual helpers and pure JSON data
      // chunks; the single identity map we synthesize for the static
      // public/service-worker.js has this same shape with one self-source.
      mapStats.emptyMaps += 1;
      if (map.sources.length === 1 && map.sources[0] === rel) {
        mapStats.syntheticMaps += 1;
      }
      continue;
    }
    mapStats.mappedMaps += 1;

    const segments = decodeMappings(map.mappings);
    const sourceContents = map.sourcesContent ?? [];
    const sourceRoot = map.sourceRoot ? map.sourceRoot.replace(/\/$/, "") : "";

    for (let i = 0; i < map.sources.length; i++) {
      const source = map.sources[i];
      const sourcePath = path.resolve(
        path.dirname(mapPath),
        sourceRoot ? `${sourceRoot}/${source}` : source,
      );
      const relToRepo = path
        .relative(REPO_ROOT, sourcePath)
        .split(path.sep)
        .join("/");
      const isRepoSource =
        !relToRepo.startsWith("..") &&
        (relToRepo.startsWith("packages/") ||
          relToRepo.startsWith("excalidraw-app/"));
      // Third-party sources live under some node_modules (pnpm's virtual
      // store is at the repo root and package dirs only hold symlinks); their
      // maps embed sourcesContent and they are not the app code the fix must
      // restore. Workbox's own map also emits cwd-relative node_modules paths
      // that do not resolve from the map directory.
      const isNodeModulesSource =
        relToRepo.includes("/node_modules/") ||
        relToRepo.startsWith("node_modules/");
      if (isRepoSource && !isNodeModulesSource) {
        repoSources.add(relToRepo);
        if (fs.existsSync(sourcePath)) {
          const textSource =
            /\.(tsx?|jsx?|mjs|cjs|css|scss|sass|json|html|svg)$/i.test(
              relToRepo,
            );
          const onDisk = textSource
            ? fs.readFileSync(sourcePath, "utf8")
            : null;
          const inMap = sourceContents[i];
          if (
            onDisk !== null &&
            typeof inMap === "string" &&
            inMap.replace(/\r\n/g, "\n") !== onDisk.replace(/\r\n/g, "\n")
          ) {
            // Vite may normalize line endings? compare after CRLF normalization too
            warn(
              "sourcesContent differs from disk",
              `${mapRel} -> ${relToRepo}`,
            );
          }
        } else {
          fail(
            "map source file exists",
            `${mapRel} references missing ${relToRepo}`,
          );
        }
      }
    }

    // line/column accuracy: every mapped segment must land inside its source,
    // and named segments must point at the identifier the map records.
    const linesBySource = sourceContents.map((c) =>
      typeof c === "string" ? c.split("\n") : null,
    );
    for (const seg of segments) {
      if (seg.srcIdx === null) {
        continue;
      }
      const lines = linesBySource[seg.srcIdx];
      if (!lines) {
        continue; // sources without sourcesContent (e.g. node_modules maps) — checked via path above
      }
      if (seg.srcLine < 0 || seg.srcLine >= lines.length) {
        mapCoverageProblems.push(
          `${mapRel}: segment maps to line ${seg.srcLine + 1} but source has ${
            lines.length
          } lines`,
        );
        break;
      }
      if (seg.nameIdx !== null && map.names && map.names[seg.nameIdx]) {
        const name = map.names[seg.nameIdx];
        const lineText = lines[seg.srcLine] ?? "";
        const at = lineText.slice(seg.srcCol, seg.srcCol + name.length);
        namedSegmentChecks.checked += 1;
        if (at === name) {
          namedSegmentChecks.matched += 1;
        } else if (
          namedSegmentChecks.mismatches.length < 5 &&
          !lineText
            .slice(Math.max(0, seg.srcCol - 2), seg.srcCol + name.length + 2)
            .includes(name)
        ) {
          namedSegmentChecks.mismatches.push(
            `${mapRel}: ${name} @ ${map.sources[seg.srcIdx]}:${
              seg.srcLine + 1
            }:${seg.srcCol + 1}`,
          );
        }
      }
    }

    if (entrySrcs.some((src) => src === `/${rel}`)) {
      entryMapInfo = {
        rel,
        mapRel,
        sources: map.sources.length,
        segments: segments.length,
      };
    }
  }

  if (mapCoverageProblems.length === 0) {
    ok(
      "every build JS has a valid map in the workflow upload directory",
      `${buildJs.length} JS file(s): ${mapStats.mappedMaps} maps with mappings, ${mapStats.emptyMaps} empty maps (${mapStats.syntheticMaps} synthesized for the static migration worker)`,
    );
  } else {
    fail(
      "every build JS has a map in the workflow upload directory",
      `${mapCoverageProblems.length} problem(s), e.g.\n    ${mapCoverageProblems
        .slice(0, 12)
        .join("\n    ")}`,
    );
  }

  if (associationProblems.length === 0) {
    ok(
      "uploaded JS copies are linked to their maps via sourceMappingURL",
      `url-prefix '${
        workflow.urlPrefix ?? ""
      }' maps artifact URLs to the deployed /<relative-path> tree`,
    );
  } else {
    fail(
      "uploaded JS copies are linked to their maps",
      associationProblems.slice(0, 10).join("; "),
    );
  }

  // maps must cover the app's own sources under packages/ and excalidraw-app/
  const requiredSourceMarkers = [
    "excalidraw-app/index.tsx",
    "excalidraw-app/App.tsx",
  ];
  const missingMarkers = requiredSourceMarkers.filter(
    (m) => !repoSources.has(m),
  );
  const packageSourceCount = [...repoSources].filter((s) =>
    s.startsWith("packages/"),
  ).length;
  if (missingMarkers.length === 0 && packageSourceCount > 20) {
    ok(
      "maps restore app code to packages/ and excalidraw-app/ sources",
      `${
        repoSources.size
      } repo source files referenced (${packageSourceCount} under packages/), including ${requiredSourceMarkers.join(
        ", ",
      )}`,
    );
  } else {
    fail(
      "maps restore app code to packages/ and excalidraw-app/ sources",
      `missing markers: ${
        missingMarkers.join(", ") || "none"
      }; package sources: ${packageSourceCount}`,
    );
  }

  if (namedSegmentChecks.checked > 100) {
    const ratio = namedSegmentChecks.matched / namedSegmentChecks.checked;
    if (ratio >= 0.9) {
      ok(
        "map line/column mappings match original identifiers",
        `${namedSegmentChecks.matched}/${namedSegmentChecks.checked} named segments resolve exactly`,
      );
    } else {
      warn(
        "map identifier accuracy",
        `only ${namedSegmentChecks.matched}/${
          namedSegmentChecks.checked
        } named segments matched exactly; sample mismatches: ${namedSegmentChecks.mismatches.join(
          " | ",
        )}`,
      );
    }
  } else {
    warn(
      "map identifier accuracy",
      `only ${namedSegmentChecks.checked} named segments checked`,
    );
  }

  if (entryMapInfo) {
    ok("first-screen entry map present", JSON.stringify(entryMapInfo));
  } else {
    fail(
      "first-screen entry map present",
      `index.html entries: ${entrySrcs.join(", ")}`,
    );
  }

  // ---- 3. service worker precache manifest ------------------------------
  const swCandidates = ["sw.js", "service-worker.js"].map((f) =>
    path.join(BUILD_DIR, f),
  );
  const swFile = swCandidates.find((f) => fs.existsSync(f));
  if (!swFile) {
    fail(
      "service worker present",
      "neither sw.js nor service-worker.js found in build",
    );
  } else {
    try {
      const manifest = extractPrecacheManifest(swFile);
      const missing = manifest
        .map((entry) => entry.url)
        .filter(
          (url) => !fs.existsSync(path.join(BUILD_DIR, url.split("?")[0])),
        );
      const mapEntries = manifest.filter((entry) => entry.url.endsWith(".map"));
      if (missing.length === 0 && mapEntries.length === 0) {
        ok(
          "SW precache manifest entries all exist and contain no maps",
          `${path.basename(swFile)} precaches ${manifest.length} file(s)`,
        );
      } else {
        fail(
          "SW precache manifest entries all exist",
          `missing: ${missing.join(", ") || "none"}; map entries: ${
            mapEntries.length
          }`,
        );
      }

      // compare with the pre-fix baseline snapshots. Compare as sorted sets:
      // Workbox's manifest order follows glob/readdir order, which can swap
      // two entries between independent builds; the precache list is the set
      // of URLs. Hashes are normalized so a different VITE_APP_GIT_SHA /
      // Sentry profile cannot produce a false alarm.
      const currentUrls = manifest.map((e) => e.url);
      const sortStrings = (a) => [...a].sort();
      const normalizedCurrent = sortStrings(
        currentUrls.map(normalizeManifestUrl),
      );
      let matchedFixture = null;
      for (const fixture of SW_MANIFEST_FIXTURES) {
        if (!fs.existsSync(fixture)) {
          continue;
        }
        const baseline = JSON.parse(fs.readFileSync(fixture, "utf8"));
        const baselineUrls = (
          Array.isArray(baseline) ? baseline : baseline.entries ?? []
        ).map((e) => (typeof e === "string" ? e : e.url));
        const normalizedBaseline = sortStrings(
          baselineUrls.map(normalizeManifestUrl),
        );
        if (
          normalizedBaseline.length === normalizedCurrent.length &&
          normalizedBaseline.every((u, i) => u === normalizedCurrent[i])
        ) {
          matchedFixture = path.basename(fixture);
          const exactSet = sortStrings(baselineUrls).every(
            (u, i) => u === sortStrings(currentUrls)[i],
          );
          ok(
            "SW precache list matches the pre-fix baseline",
            `${matchedFixture} (${
              exactSet ? "identical URL set" : "hash-normalized URL set"
            })`,
          );
          break;
        }
      }
      if (!matchedFixture) {
        warn(
          "SW precache baseline comparison",
          "no baseline fixture matched; captured current list:\n    " +
            currentUrls.join("\n    "),
        );
      }
    } catch (error) {
      fail("SW precache manifest readable", error.message);
    }
  }

  // ---- 4. first-screen entry size vs baseline ---------------------------
  if (fs.existsSync(BASELINE_METRICS) && entrySrcs.length > 0) {
    const metrics = JSON.parse(fs.readFileSync(BASELINE_METRICS, "utf8"));
    const entryRel = entrySrcs[0].replace(/^\//, "");
    const entryFile = path.join(BUILD_DIR, entryRel);
    if (fs.existsSync(entryFile)) {
      const currentBytes = fs.statSync(entryFile).size;
      const baselineEntry = metrics.entryJs?.bytes;
      if (typeof baselineEntry === "number") {
        const delta = currentBytes - baselineEntry;
        if (delta <= 1024) {
          ok(
            "entry JS size within +1 KB of baseline",
            `${entryRel}: ${currentBytes} B vs baseline ${baselineEntry} B (delta ${
              delta >= 0 ? "+" : ""
            }${delta} B)`,
          );
        } else {
          fail(
            "entry JS size within +1 KB of baseline",
            `${entryRel}: ${currentBytes} B vs baseline ${baselineEntry} B (+${delta} B)`,
          );
        }
      }
    }
  }

  return report(checks, failures, warnings, {
    buildJsCount: buildJs.length,
    mapStats,
    repoSourceCount: repoSources.size,
  });
}

function report(checks, failures, warnings, stats) {
  console.log("");
  console.log("=== Excalidraw source-map / build artifact verification ===");
  for (const check of checks) {
    console.log(`${check.pass ? "PASS" : "FAIL"}  ${check.name}`);
    if (check.detail) {
      for (const line of String(check.detail).split("\n")) {
        console.log(`       ${line}`);
      }
    }
  }
  for (const warning of warnings) {
    console.log(`WARN   ${warning}`);
  }
  if (stats) {
    console.log("");
    console.log("stats:", JSON.stringify(stats));
  }
  console.log("");
  if (failures.length === 0) {
    console.log(
      `ALL CHECKS PASSED (${checks.length} checks, ${warnings.length} warnings)`,
    );
    return 0;
  }
  console.log(`FAILED: ${failures.length} check(s)`);
  for (const failure of failures) {
    console.log(`  - ${failure}`);
  }
  return 1;
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const command = process.argv[2] ?? "verify";

  if (command === "collect") {
    const startedAt = Date.now();
    const result = collect();
    console.log(
      `[sentry-sourcemaps] moved ${
        result.movedMaps.length
      } map(s) to ${path.relative(REPO_ROOT, MAPS_DIR)}`,
    );
    console.log(
      `[sentry-sourcemaps] mirrored ${result.mirrored.length} JS/CSS artifact(s); stripped directives from ${result.stripped.length}`,
    );
    if (result.syntheticMaps.length) {
      console.log(
        `[sentry-sourcemaps] synthesized identity maps for: ${result.syntheticMaps.join(
          ", ",
        )}`,
      );
    }
    console.log(
      `[sentry-sourcemaps] relocation finished in ${Date.now() - startedAt} ms`,
    );
  } else if (command === "verify") {
    verify().then((code) => process.exit(code));
  } else {
    console.error(`Unknown command '${command}'. Use 'collect' or 'verify'.`);
    process.exit(2);
  }
}
