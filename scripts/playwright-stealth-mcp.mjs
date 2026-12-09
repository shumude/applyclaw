#!/usr/bin/env node
/**
 * stealth-playwright-mcp — drop-in MCP server for AI agents that need to
 * drive a real browser through sites that fingerprint automation (Cloudflare
 * Turnstile, hCaptcha JS probes, DataDome, PerimeterX, etc.).
 *
 * Same tool surface as `@playwright/mcp` — same names, descriptions, and
 * JSON schemas — wired to `patchright` instead of vanilla Playwright.
 * Agents that work against the upstream MCP work here unchanged; calls
 * just route through patchright's stealth-patched browser.
 *
 * Configure in your MCP client (Claude Code / Cursor / Claude Desktop):
 *
 *   {
 *     "mcpServers": {
 *       "playwright": {
 *         "command": "node",
 *         "args": [
 *           "node_modules/stealth-playwright-mcp/bin/server.mjs",
 *           "--user-data-dir", "/path/to/persistent/profile",
 *           "--viewport-size", "1280,900"
 *         ]
 *       }
 *     }
 *   }
 *
 * CLI args:
 *   --user-data-dir <path>      Required. Persistent profile dir (cookies + login).
 *   --viewport-size <WxH>       Default 1280x900.
 *   --browser <chromium>        Default chromium (patchright's bundled patched binary).
 *   --headless                  Force headless (auto-enabled on headless Linux without DISPLAY).
 *   --headed                    Force headed even if no DISPLAY is detected.
 *
 * MIT licensed. https://github.com/shumude/stealth-playwright-mcp
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { chromium } from 'patchright';
import { z } from 'zod';
import { resolve, isAbsolute } from 'node:path';
import { existsSync, unlinkSync, statSync, mkdirSync, writeFileSync } from 'node:fs';

// ─── CLI parsing ──────────────────────────────────────────────────────
function getArg(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx > -1 ? process.argv[idx + 1] : undefined;
}
function hasFlag(name) { return process.argv.includes(`--${name}`); }

const USER_DATA_DIR = getArg('user-data-dir');
const VIEWPORT_STR = getArg('viewport-size') || '1280,900';
const [VW, VH] = VIEWPORT_STR.split(/[x,]/).map(n => parseInt(n, 10));
const BROWSER = getArg('browser') || 'chromium';
const LOG_FILE = getArg('log-file');

// Lightweight logger. Writes to stderr always, and to LOG_FILE if given so
// callers (e.g. our drafter) can tail what tools are being called even when
// stderr is swallowed by the parent process.
import { appendFileSync } from 'node:fs';
function mcpLog(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.error(line);
  if (LOG_FILE) { try { appendFileSync(LOG_FILE, line + '\n', 'utf-8'); } catch {} }
}

if (!USER_DATA_DIR) {
  console.error('FATAL: --user-data-dir is required.');
  console.error('Pass the path to a persistent Chrome profile dir. It will be created if it does not exist.');
  console.error('Example: --user-data-dir ~/.cache/my-agent-profile');
  process.exit(1);
}

if (!Number.isFinite(VW) || !Number.isFinite(VH) || VW < 100 || VH < 100) {
  console.error(`FATAL: invalid --viewport-size "${VIEWPORT_STR}". Use "WIDTHxHEIGHT" (e.g. 1280x900) or "WIDTH,HEIGHT".`);
  process.exit(1);
}

// Resolve and ensure the profile dir exists. Patchright will populate it.
const profileDir = isAbsolute(USER_DATA_DIR) ? USER_DATA_DIR : resolve(process.cwd(), USER_DATA_DIR);
try { mkdirSync(profileDir, { recursive: true }); } catch {}

// Headed vs headless detection. Default: headed (better stealth). But if
// we're on Linux with no DISPLAY (typical CI / server / cron context) and
// the user didn't ask for headed, fall back to headless automatically — a
// headed launch in that environment crashes with an unhelpful "Missing X
// server or $DISPLAY" error.
function pickHeadless() {
  if (hasFlag('headless')) return true;
  if (hasFlag('headed')) return false;
  if (process.platform !== 'linux') return false;
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) return false;
  console.error('[stealth-playwright-mcp] No DISPLAY detected on Linux; falling back to headless. Pass --headed to override.');
  return true;
}
const HEADLESS = pickHeadless();

// ─── Profile-lock cleanup ─────────────────────────────────────────────
// Chrome writes a SingletonLock symlink + Singleton{Socket,Cookie} files to
// the profile dir to prevent two Chrome instances from sharing it. On a
// clean exit Chrome cleans these up. On a hard kill (which happens when an
// MCP client crashes) they linger and the next launch fails with
// "Failed to create a ProcessSingleton". We detect stale locks on startup.
function cleanStaleSingletons() {
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    const p = `${profileDir}/${name}`;
    if (!existsSync(p)) continue;
    // SingletonLock points at HOSTNAME-PID. If that PID isn't alive, lock
    // is stale and safe to remove. We can't easily check this from Node
    // (would require parsing the symlink target), so we use a softer
    // heuristic: if the lock is > 30s old AND no chromium process owns
    // this profile dir, it's stale. The 30s window protects a freshly-
    // launched sibling that hasn't fully initialised.
    try {
      const stat = statSync(p, { throwIfNoEntry: false });
      if (!stat) continue;
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs < 30_000) continue; // too fresh, leave alone
      // Probe: try `lsof` if available (Linux/mac). If no process owns
      // the lock file, remove it.
      // (This is best-effort; on permission errors we just skip.)
      try {
        const { execSync } = require('node:child_process');
        const owners = execSync(`lsof "${p}" 2>/dev/null | tail -n +2 | wc -l`, { encoding: 'utf8' }).trim();
        if (owners === '0') {
          unlinkSync(p);
          console.error(`[stealth-playwright-mcp] Removed stale ${name} (age ${Math.round(ageMs/1000)}s, no owner)`);
        }
      } catch {
        // No lsof, or other failure — try to remove anyway after the 30s grace
        try { unlinkSync(p); console.error(`[stealth-playwright-mcp] Removed stale ${name}`); } catch {}
      }
    } catch {}
  }
}
cleanStaleSingletons();

// ─── Verbatim tool definitions (byte-for-byte from @playwright/mcp) ───
// Descriptions, titles, and field descriptions match @playwright/mcp so
// agent prompts work without modification. The only thing that changes is
// what runs behind these names — patchright instead of vanilla Playwright.

const elementTargetDescription = 'Exact target element reference from the page snapshot, or a unique element selector';

const elementSchema = z.object({
  element: z.string().optional().describe('Human-readable element description used to obtain permission to interact with the element'),
  target: z.string().describe(elementTargetDescription),
});

const optionalElementSchema = z.object({
  element: z.string().optional().describe('Human-readable element description used to obtain permission to interact with the element'),
  target: z.string().optional().describe(elementTargetDescription),
});

const clickSchema = elementSchema.extend({
  doubleClick: z.boolean().optional().describe('Whether to perform a double click instead of a single click'),
  button: z.enum(['left', 'right', 'middle']).optional().describe('Button to click, defaults to left'),
  modifiers: z.array(z.enum(['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'])).optional().describe('Modifier keys to press'),
});

const typeSchema = elementSchema.extend({
  text: z.string().describe('Text to type into the element'),
  submit: z.boolean().optional().describe('Whether to submit entered text (press Enter after)'),
  slowly: z.boolean().optional().describe('Whether to type one character at a time. Useful for triggering key handlers in the page. By default entire text is filled in at once.'),
});

const selectOptionSchema = elementSchema.extend({
  values: z.array(z.string()).describe('Array of values to select in the dropdown. This can be a single value or multiple values.'),
});

const evaluateSchema = optionalElementSchema.extend({
  function: z.string().describe('() => { /* code */ } or (element) => { /* code */ } when element is provided'),
  filename: z.string().optional().describe('Filename to save the result to. If not provided, result is returned as text.'),
});

const screenshotSchema = optionalElementSchema.extend({
  type: z.enum(['png', 'jpeg']).default('png').describe('Image format for the screenshot. Default is png.'),
  filename: z.string().optional().describe('File name to save the screenshot to. Defaults to `page-{timestamp}.{png|jpeg}` if not specified. Prefer relative file names to stay within the output directory.'),
  fullPage: z.boolean().optional().describe('When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. Cannot be used with element screenshots.'),
});

const TOOLS = [
  {
    name: 'browser_navigate',
    title: 'Navigate to a URL',
    description: 'Navigate to a URL',
    inputSchema: z.object({ url: z.string().describe('The URL to navigate to') }),
  },
  {
    name: 'browser_snapshot',
    title: 'Page snapshot',
    description: 'Capture accessibility snapshot of the current page, this is better than screenshot',
    inputSchema: z.object({
      target: z.string().optional().describe(elementTargetDescription),
      filename: z.string().optional().describe('Save snapshot to markdown file instead of returning it in the response.'),
      depth: z.number().optional().describe('Limit the depth of the snapshot tree'),
      boxes: z.boolean().optional().describe("Include each element's bounding box as [box=x,y,width,height] in the snapshot"),
    }),
  },
  { name: 'browser_click', title: 'Click', description: 'Perform click on a web page', inputSchema: clickSchema },
  { name: 'browser_type', title: 'Type text', description: 'Type text into editable element', inputSchema: typeSchema },
  {
    name: 'browser_fill_form',
    title: 'Fill form',
    description: 'Fill multiple form fields',
    inputSchema: z.object({
      fields: z.array(elementSchema.extend({
        name: z.string().describe('Human-readable field name'),
        type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']).describe('Type of the field'),
        value: z.string().describe('Value to fill in the field. If the field is a checkbox, the value should be `true` or `false`. If the field is a combobox, the value should be the text of the option.'),
      })).describe('Fields to fill in'),
    }),
  },
  { name: 'browser_select_option', title: 'Select option', description: 'Select an option in a dropdown', inputSchema: selectOptionSchema },
  {
    name: 'browser_press_key',
    title: 'Press a key',
    description: 'Press a key on the keyboard',
    inputSchema: z.object({ key: z.string().describe('Name of the key to press or a character to generate, such as `ArrowLeft` or `a`') }),
  },
  {
    name: 'browser_file_upload',
    title: 'Upload files',
    description: 'Upload one or multiple files. Use AFTER clicking the upload button (the click registers a filechooser handler that this call consumes).',
    inputSchema: z.object({
      // Accept either array of strings (canonical) or a single string (Claude
      // frequently calls with the singular form). Both coerce to array
      // server-side in the handler. We also accept `path` (singular) as an
      // alias since Claude tries that too.
      paths: z.union([z.array(z.string()), z.string()]).optional().describe('Absolute path(s) to file(s) to upload. Accepts a single path string or an array of strings.'),
      path: z.string().optional().describe('Alias for paths when uploading a single file.'),
    }),
  },
  {
    name: 'browser_evaluate',
    title: 'Evaluate JavaScript',
    description: 'Evaluate JavaScript expression on page or element. WARNING: code runs in the page context with full DOM access; never pass untrusted user input directly.',
    inputSchema: evaluateSchema,
  },
  {
    name: 'browser_wait_for',
    title: 'Wait for',
    description: 'Wait for text to appear or disappear or a specified time to pass',
    inputSchema: z.object({
      time: z.number().optional().describe('The time to wait in seconds'),
      text: z.string().optional().describe('The text to wait for'),
      textGone: z.string().optional().describe('The text to wait for to disappear'),
    }),
  },
  { name: 'browser_take_screenshot', title: 'Take a screenshot', description: `Take a screenshot of the current page. You can't perform actions based on the screenshot, use browser_snapshot for actions.`, inputSchema: screenshotSchema },
  { name: 'browser_close', title: 'Close browser', description: 'Close the page', inputSchema: z.object({}) },
  {
    name: 'browser_resize',
    title: 'Resize browser window',
    description: 'Resize the browser window',
    inputSchema: z.object({ width: z.number().describe('Width of the browser window'), height: z.number().describe('Height of the browser window') }),
  },
];

// Convert Zod schemas to JSON Schema for MCP ListTools response.
function zodToJsonSchema(zodSchema) {
  function convert(s) {
    if (!s || !s._def) return { type: 'object' };
    const t = s._def.typeName;
    if (t === 'ZodObject') {
      const props = {};
      const required = [];
      const shape = typeof s._def.shape === 'function' ? s._def.shape() : s._def.shape;
      for (const [k, v] of Object.entries(shape)) {
        props[k] = convert(v);
        if (v._def.description) props[k].description = v._def.description;
        if (v._def.typeName !== 'ZodOptional' && v._def.typeName !== 'ZodDefault') required.push(k);
      }
      return { type: 'object', properties: props, ...(required.length ? { required } : {}) };
    }
    if (t === 'ZodString') return { type: 'string' };
    if (t === 'ZodNumber') return { type: 'number' };
    if (t === 'ZodBoolean') return { type: 'boolean' };
    if (t === 'ZodEnum') return { type: 'string', enum: s._def.values };
    if (t === 'ZodArray') return { type: 'array', items: convert(s._def.type) };
    if (t === 'ZodOptional') { const inner = convert(s._def.innerType); inner.description = s._def.innerType._def.description || inner.description; return inner; }
    if (t === 'ZodDefault') { const inner = convert(s._def.innerType); inner.default = s._def.defaultValue(); return inner; }
    return { type: 'object' };
  }
  return convert(zodSchema);
}

// ─── Browser session state ────────────────────────────────────────────
// Single persistent context, single active page. A launch-promise gate
// prevents concurrent first-tool-call races (without it, two parallel
// browser_navigate calls before the browser is ready would each try to
// launch, fight over the profile lock, and crash both).

let context = null;
let page = null;
let launchPromise = null;
// Set to a `page.waitForEvent('filechooser', ...)` promise when a click
// is about to fire on something that *might* open a file picker. Consumed
// by browser_file_upload. Cleared after upload or on timeout.
let pendingFileChooser = null;

async function ensureBrowser() {
  if (context) return;
  if (launchPromise) { await launchPromise; return; }
  launchPromise = (async () => {
    const launchOptions = {
      headless: HEADLESS,
      viewport: { width: VW, height: VH },
      args: ['--disable-blink-features=AutomationControlled'],
    };
    // Patchright supports `channel: 'chrome'` if real Chrome is installed.
    // But its stealth patches target the bundled Chromium; using real Chrome
    // bypasses them. Default to bundled. Power users who want real Chrome
    // can pass --browser=chrome (mostly useful when the bundled binary is
    // missing OS deps).
    if (BROWSER === 'chrome') launchOptions.channel = 'chrome';
    try {
      context = await chromium.launchPersistentContext(profileDir, launchOptions);
    } catch (err) {
      // Most common failure: patchright's Chromium isn't installed.
      // Give a clear, actionable message instead of a stacktrace.
      if (/Executable doesn't exist/.test(err.message)) {
        console.error('\n  Patchright Chromium not installed. Run this once:\n    npx patchright install chromium\n');
      } else if (/ProcessSingleton/.test(err.message)) {
        console.error('\n  Profile is in use by another browser instance.');
        console.error('  Either close it, or point --user-data-dir at a different path.\n');
      }
      throw err;
    }
    page = context.pages()[0] || await context.newPage();
    // Track the most-recently-active page so tools always operate on the
    // tab the user (or the agent) is looking at.
    context.on('page', p => { page = p; });
    context.on('close', () => { context = null; page = null; });
  })();
  try { await launchPromise; }
  finally { launchPromise = null; }
}

async function closeBrowser() {
  try { await context?.close(); } catch {}
  context = null; page = null;
}

// ─── Snapshot generation ──────────────────────────────────────────────
// Returns the accessibility tree in @playwright/mcp's format (YAML aria
// with `[ref=e123]` element references). We wait for network-idle on the
// first snapshot after a navigate, so the snapshot reflects a settled page
// rather than a half-loaded one (the empty-snapshot bug we hit in dev).
// Per-snapshot map from ref ("eN") to the Frame that owns it. Lets us
// resolve a click on an iframe-nested element without selector ambiguity.
// Reset at the start of every snapshot.
let refFrameMap = new Map();

// Tag interactive elements in a single frame. `startCounter` lets us mint
// globally unique refs across the whole frame tree.
async function tagFrameRefs(frame, startCounter) {
  return await frame.evaluate((startCounter) => {
    document.querySelectorAll('[data-mcp-ref]').forEach(el => el.removeAttribute('data-mcp-ref'));
    const SELECTOR = [
      'a', 'button', 'input', 'textarea', 'select',
      '[role=button]', '[role=link]', '[role=tab]', '[role=checkbox]',
      '[role=radio]', '[role=combobox]', '[role=textbox]', '[role=menuitem]',
      '[role=option]', '[role=switch]', '[contenteditable=true]',
      '[onclick]', 'summary', 'label',
    ].join(',');
    const els = Array.from(document.querySelectorAll(SELECTOR));
    const out = [];
    let i = startCounter;
    for (const el of els) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (r.width === 0 && r.height === 0 && el.tagName !== 'INPUT') continue;
      i += 1;
      const ref = `e${i}`;
      el.setAttribute('data-mcp-ref', ref);
      const role = el.getAttribute('role') ||
        ({ A: 'link', BUTTON: 'button', INPUT: el.type === 'submit' ? 'button' : 'textbox',
           TEXTAREA: 'textbox', SELECT: 'combobox', SUMMARY: 'button', LABEL: 'label' })[el.tagName] ||
        el.tagName.toLowerCase();
      const raw = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.value || '').trim();
      const name = raw.replace(/\s+/g, ' ').slice(0, 120);
      out.push({ ref, role, name });
    }
    return { refs: out, next: i };
  }, startCounter).catch(() => ({ refs: [], next: startCounter }));
}

// Tag every same-origin frame in the page. Cross-origin frames throw on
// .evaluate() and we silently skip them (they're isolated from us anyway).
// Updates `refFrameMap` so locatorFor can resolve any ref to its frame.
async function tagAllFrameRefs() {
  refFrameMap = new Map();
  const allRefs = [];
  // Per-frame snapshot text for the splice step.
  const frameSnapshots = new Map(); // frame → { refs, text }
  let counter = 0;
  for (const frame of page.frames()) {
    const { refs, next } = await tagFrameRefs(frame, counter);
    counter = next;
    for (const r of refs) refFrameMap.set(r.ref, frame);
    // Per-frame ariaSnapshot. Cross-origin throws; catch and continue.
    const text = await frame.locator('body').ariaSnapshot({ ref: true }).catch(() => '');
    frameSnapshots.set(frame, { refs, text });
    allRefs.push(...refs);
  }
  return { allRefs, frameSnapshots };
}

// Splice [ref=eN] into the YAML aria snapshot by matching `role "Name"`
// lines. We walk the refs in document order and consume them as we find
// matching lines top-to-bottom. Lines without a match are left untouched.
function spliceRefsIntoSnapshot(yaml, refs) {
  if (!refs.length) return yaml;
  const queue = refs.slice();
  const lines = yaml.split('\n');
  const result = [];
  for (const line of lines) {
    if (line.includes('[ref=')) { result.push(line); continue; }
    // Find a queued ref whose role+name matches this line. We match on
    // the role token and the quoted name — loose enough to handle the
    // common formats: `- button "Apply"`, `- link "Home"`, `- textbox`.
    let matchedIdx = -1;
    for (let i = 0; i < queue.length; i++) {
      const { role, name } = queue[i];
      const roleRe = new RegExp(`\\b${role}\\b`, 'i');
      if (!roleRe.test(line)) continue;
      if (name) {
        // Name must appear in the line (loose: quoted or in text)
        const snippet = name.slice(0, 40); // long names get truncated in YAML too
        if (!line.includes(snippet) && !line.toLowerCase().includes(snippet.toLowerCase())) continue;
      }
      matchedIdx = i;
      break;
    }
    if (matchedIdx >= 0) {
      const { ref } = queue.splice(matchedIdx, 1)[0];
      // Inject [ref=eN] before any trailing `:` or end-of-line
      const injected = line.replace(/(:?\s*)$/, ` [ref=${ref}]$1`);
      result.push(injected);
    } else {
      result.push(line);
    }
  }
  return result.join('\n');
}

async function snapshotPage(opts = {}) {
  await ensureBrowser();
  // Give the page a moment to settle if it's mid-load. networkidle is
  // tighter than domcontentloaded — Cloudflare challenges resolve before
  // networkidle, regular nav settles quickly, and SPAs that genuinely
  // never go idle hit the 3s cap.
  await page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
  const { frameSnapshots } = await tagAllFrameRefs();
  // Build the top-level snapshot. For each iframe placeholder ("- iframe")
  // in the YAML, append the child frame's tagged snapshot indented under it.
  // This way Claude sees iframe-nested elements with refs in a single
  // unified tree, matching upstream @playwright/mcp behavior.
  const mainFrame = page.mainFrame();
  const main = frameSnapshots.get(mainFrame) || { refs: [], text: '' };
  let text = spliceRefsIntoSnapshot(main.text, main.refs);
  // Replace each `- iframe` line with the nested frame's snapshot.
  const childFrames = mainFrame.childFrames();
  if (childFrames.length) {
    const lines = text.split('\n');
    const out = [];
    let frameIdx = 0;
    for (const line of lines) {
      out.push(line);
      const m = line.match(/^(\s*)-\s+iframe\s*$/);
      if (m && frameIdx < childFrames.length) {
        const child = childFrames[frameIdx++];
        const childSnap = frameSnapshots.get(child) || { refs: [], text: '' };
        const childText = spliceRefsIntoSnapshot(childSnap.text, childSnap.refs);
        const indent = m[1] + '  ';
        for (const cl of childText.split('\n')) {
          if (cl) out.push(indent + cl);
        }
      }
    }
    text = out.join('\n');
  }
  const url = page.url();
  const title = await page.title().catch(() => '');
  let body = `### Page state\n- URL: ${url}\n- Title: ${title}\n\n### Page snapshot\n\`\`\`yaml\n${text}\n\`\`\``;
  if (opts.depth && Number.isFinite(opts.depth)) {
    const lines = body.split('\n');
    body = lines.filter(l => {
      const indent = l.match(/^(\s*)/)[1].length;
      return indent <= opts.depth * 2;
    }).join('\n');
  }
  if (opts.filename) {
    const abs = isAbsolute(opts.filename) ? opts.filename : resolve(process.cwd(), opts.filename);
    try { writeFileSync(abs, body, 'utf-8'); return `Snapshot saved to ${abs}`; }
    catch (e) { return `Snapshot save failed: ${e.message}\n\n${body}`; }
  }
  return body;
}

// Resolve a target reference to a Locator. Supports:
//   - "[ref=e123]" — ref Claude got from a prior snapshot
//   - Playwright engine prefixes (text=, role=, css=, xpath=)
//   - Raw CSS-like selectors (button.foo, [data-x], #id, etc.)
//   - Bare human text ("Apply", "Submit application") — falls back to a
//     cascade of role→text→placeholder matchers, picking the first with
//     a hit. Returns `.first()` to avoid strict-mode violations when a
//     page has multiple matching elements (e.g. mobile+desktop nav).
function looksLikeCssSelector(s) {
  // Playwright-engine prefixed
  if (/^(text|role|css|xpath|nth|aria-ref|internal)=/.test(s)) return true;
  // Unambiguous CSS starting chars
  if (/^[.#\[]/.test(s)) return true;
  // Tag.class / tag#id / tag[attr] without spaces
  if (/^[a-z][a-z0-9-]*[#.\[]/i.test(s)) return true;
  // Has a structural combinator
  if (/[>~+]|::|\*/.test(s)) return true;
  // Bare tag name (no spaces, no quotes)
  if (/^[a-z][a-z0-9-]*$/i.test(s)) return true;
  return false;
}

async function locatorFor(target) {
  if (!target) return null;
  // Ref resolution. Accept any of:
  //   "[ref=e23]"  — taken straight from the snapshot
  //   "e23"        — bare ref (some clients strip the brackets)
  //   "ref=e23"    — engine-style
  // All resolve to the element we tagged with data-mcp-ref="e23". We look
  // up the owning frame in refFrameMap so iframe-nested elements are found
  // in their actual frame, not via the top-level page.locator.
  function locForRef(ref) {
    const frame = refFrameMap.get(ref) || page.mainFrame();
    return frame.locator(`[data-mcp-ref="${ref}"]`);
  }
  const refMatch = target.match(/(?:\[?ref=)?\b(e\d+)\]?$/);
  if (refMatch && /^(\[?ref=|e\d+)/.test(target.trim())) {
    return locForRef(refMatch[1]);
  }
  const embeddedRef = target.match(/\[ref=(e\d+)\]/);
  if (embeddedRef) return locForRef(embeddedRef[1]);

  // Snapshot-ref shape from `@playwright/mcp`: `tag "Accessible Name"`. Map
  // it onto getByRole when the tag is a known ARIA role.
  const snapMatch = target.match(/^([a-z]+)\s+"(.+)"$/i);
  if (snapMatch) {
    const [, tag, name] = snapMatch;
    const roleMap = { button: 'button', link: 'link', tab: 'tab', a: 'link', textbox: 'textbox', input: 'textbox', combobox: 'combobox', checkbox: 'checkbox', radio: 'radio' };
    const role = roleMap[tag.toLowerCase()];
    if (role) {
      const loc = page.getByRole(role, { name, exact: false }).first();
      try { if (await loc.count() > 0) return loc; } catch {}
    }
  }

  if (looksLikeCssSelector(target)) return page.locator(target);

  // Bare text: try a cascade. First locator with count>0 wins. Always .first()
  // so strict-mode violations don't sink a click on a page with duplicate
  // mobile+desktop buttons (Handshake's Apply button hits this).
  const candidates = [
    page.getByRole('button', { name: target, exact: false }),
    page.getByRole('link', { name: target, exact: false }),
    page.getByRole('tab', { name: target, exact: false }),
    page.getByLabel(target, { exact: false }),
    page.getByPlaceholder(target, { exact: false }),
    page.getByText(target, { exact: false }),
  ];
  for (const c of candidates) {
    try {
      if (await c.count() > 0) return c.first();
    } catch {}
  }
  // Nothing matched. Throwing here (instead of returning page.locator(target))
  // saves the caller a 30s click-timeout on a non-existent element and gives
  // Claude a faster, clearer signal to try a different label.
  throw new Error(`No element matches "${target}" via role/label/placeholder/text. Take a fresh browser_snapshot and use a label or selector that appears on the page.`);
}

// ─── Tool implementations ─────────────────────────────────────────────
const handlers = {
  async browser_navigate({ url }) {
    await ensureBrowser();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Stealth-patched browsers still need a moment for Cloudflare's JS
    // challenge to resolve. We wait for networkidle inside snapshotPage().
    return await snapshotPage();
  },

  async browser_snapshot(args = {}) {
    return await snapshotPage(args);
  },

  async browser_click({ target, doubleClick, button, modifiers }) {
    await ensureBrowser();
    const loc = await locatorFor(target);
    const opts = {};
    if (button) opts.button = button;
    if (modifiers) opts.modifiers = modifiers;
    // Proactively listen for a filechooser BEFORE clicking — if this click
    // opens a file picker, we need the handler registered before the modal
    // opens or we lose the event. The promise lives in pendingFileChooser
    // until browser_file_upload consumes it (or 30s passes).
    pendingFileChooser = page.waitForEvent('filechooser', { timeout: 30000 }).catch(() => null);
    const doClick = (extra = {}) => doubleClick ? loc.dblclick({ ...opts, ...extra }) : loc.click({ ...opts, ...extra });
    try {
      // Lower the default 30s actionability wait to 8s. If the element is
      // genuinely interactable, 8s is plenty. If it's blocked by an overlay
      // or transition, we want to fall through to scroll+force fast.
      await doClick({ timeout: 8000 });
    } catch (e) {
      // Common Handshake/Workday pattern: button is visible but Playwright's
      // actionability check fails (intercepted by transparent overlay,
      // off-screen, or animating). Scroll into view + force click usually
      // succeeds where the gated click times out.
      try { await loc.scrollIntoViewIfNeeded({ timeout: 2000 }); } catch {}
      await doClick({ force: true, timeout: 5000 });
    }
    return await snapshotPage();
  },

  async browser_type({ target, text, submit, slowly }) {
    await ensureBrowser();
    const loc = await locatorFor(target);
    if (slowly) await loc.pressSequentially(text, { delay: 30 });
    else await loc.fill(text);
    if (submit) await loc.press('Enter');
    return await snapshotPage();
  },

  async browser_fill_form({ fields }) {
    await ensureBrowser();
    for (const f of fields) {
      const loc = await locatorFor(f.target);
      switch (f.type) {
        case 'textbox':
          await loc.fill(String(f.value));
          break;
        case 'checkbox':
          if (String(f.value).toLowerCase() === 'true') await loc.check();
          else await loc.uncheck();
          break;
        case 'radio':
          await loc.check();
          break;
        case 'combobox':
          try { await loc.selectOption({ label: f.value }); }
          catch { await loc.fill(String(f.value)); }
          break;
        case 'slider':
          await loc.fill(String(f.value));
          break;
      }
    }
    return await snapshotPage();
  },

  async browser_select_option({ target, values }) {
    await ensureBrowser();
    const loc = await locatorFor(target);
    await loc.selectOption(values);
    return await snapshotPage();
  },

  async browser_press_key({ key }) {
    await ensureBrowser();
    await page.keyboard.press(key);
    return await snapshotPage();
  },

  async browser_file_upload(args) {
    await ensureBrowser();
    // Coerce common arg-shape mistakes: paths can be string or array;
    // `path` is accepted as an alias. Empty/missing → error (not cancel),
    // because cancel-on-missing previously caused Claude to think uploads
    // succeeded when they hadn't.
    let paths = args.paths;
    if (typeof paths === 'string') paths = [paths];
    if (!paths && args.path) paths = [args.path];
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new Error('browser_file_upload: need `paths` as an array of absolute file paths (or `path` for a single file). Example: { "paths": ["/abs/path/to/file.pdf"] }');
    }
    // Three paths, in order of preference:
    //
    // 1. A pending filechooser event from a recent browser_click. This is
    //    the `@playwright/mcp` pattern: when Claude clicks the "Upload"
    //    button, we proactively start listening; when Claude then calls
    //    browser_file_upload, the chooser is already in our hand.
    if (pendingFileChooser) {
      try {
        const chooser = await pendingFileChooser;
        pendingFileChooser = null;
        await chooser.setFiles(paths);
        await page.waitForTimeout(500);
        return await snapshotPage();
      } catch (e) {
        pendingFileChooser = null;
        // fall through to other strategies
      }
    }
    // 2. A visible <input type="file"> on the page. Use setInputFiles
    //    directly — bypasses the chooser entirely.
    const inputs = await page.locator('input[type="file"]').all();
    if (inputs.length) {
      // Prefer the first VISIBLE input; many sites hide their real input
      // and proxy clicks through a styled button.
      let target = inputs[0];
      for (const inp of inputs) {
        if (await inp.isVisible().catch(() => false)) { target = inp; break; }
      }
      await target.setInputFiles(paths);
      await page.waitForTimeout(500);
      return await snapshotPage();
    }
    // 3. Speculative: maybe the chooser will open as a side effect of
    //    something Claude just did. Short window.
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 3000 }).catch(() => null);
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(paths);
      await page.waitForTimeout(500);
      return await snapshotPage();
    }
    return 'No file input or pending chooser found. Click the upload button via browser_click first, then call browser_file_upload.';
  },

  async browser_evaluate({ target, function: fnStr, filename }) {
    await ensureBrowser();
    let result;
    // Hard ceiling on user-supplied code. One site wedged a draft
    // for 20 min because Claude evaluated `async () => await fetch(...)` and
    // the network call hung indefinitely. Playwright's page.evaluate doesn't
    // honour our timeout settings for the JS body itself, so we race it.
    const EVAL_TIMEOUT_MS = 15000;
    // Try to parse `fn` as a function expression first. If that fails
    // (Claude often writes `() => ( const x = ... )`, which is invalid arrow
    // syntax), rewrite as a plain function body so statements are legal.
    const runFn = (fn, el) => {
      try {
        // eslint-disable-next-line no-eval
        const f = (0, eval)('(' + fn + ')');
        if (typeof f === 'function') return f(el);
        return f;
      } catch {
        // Strip a busted arrow wrapper `() => ( ... )` and run the body
        // as a function block. Lets statements (const/let/if/etc.) execute.
        const m = fn.match(/^\s*(?:\(\s*[^)]*\)|[a-zA-Z_$][\w$]*)\s*=>\s*\(\s*([\s\S]*?)\s*\)\s*$/);
        const body = m ? m[1] : fn;
        // eslint-disable-next-line no-new-func
        return new Function('el', body.includes('return') ? body : body + '\nreturn undefined;')(el);
      }
    };
    const evalPromise = target
      ? (async () => {
          const loc = await locatorFor(target);
          const handle = await loc.elementHandle();
          return page.evaluate(([el, fn, runFnStr]) => {
            // eslint-disable-next-line no-eval, no-new-func
            return (0, eval)('(' + runFnStr + ')')(fn, el);
          }, [handle, fnStr, runFn.toString()]);
        })()
      : page.evaluate(([fn, runFnStr]) => {
          // eslint-disable-next-line no-eval, no-new-func
          return (0, eval)('(' + runFnStr + ')')(fn, undefined);
        }, [fnStr, runFn.toString()]);
    result = await Promise.race([
      evalPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`browser_evaluate exceeded ${EVAL_TIMEOUT_MS}ms`)), EVAL_TIMEOUT_MS)),
    ]);
    const serialized = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    if (filename) {
      const abs = isAbsolute(filename) ? filename : resolve(process.cwd(), filename);
      writeFileSync(abs, serialized, 'utf-8');
      return `Saved evaluation result to ${abs}`;
    }
    return `Result:\n${serialized}`;
  },

  async browser_wait_for({ time, text, textGone }) {
    await ensureBrowser();
    if (time) await page.waitForTimeout(time * 1000);
    if (text) await page.locator(`text=${text}`).waitFor({ state: 'visible', timeout: 30000 });
    if (textGone) await page.locator(`text=${textGone}`).waitFor({ state: 'hidden', timeout: 30000 });
    return await snapshotPage();
  },

  async browser_take_screenshot({ target, type = 'png', filename, fullPage }) {
    await ensureBrowser();
    const opts = { type, fullPage: !!fullPage };
    let buf;
    if (target) {
      const loc = await locatorFor(target);
      buf = await loc.screenshot(opts);
    } else {
      buf = await page.screenshot(opts);
    }
    if (filename) {
      const abs = isAbsolute(filename) ? filename : resolve(process.cwd(), filename);
      writeFileSync(abs, buf);
      return { content: [{ type: 'text', text: `Screenshot saved to ${abs}` }] };
    }
    return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: `image/${type}` }] };
  },

  async browser_close() {
    await closeBrowser();
    return 'Browser closed.';
  },

  async browser_resize({ width, height }) {
    await ensureBrowser();
    await page.setViewportSize({ width, height });
    return await snapshotPage();
  },
};

// ─── MCP server wiring ────────────────────────────────────────────────
const server = new Server(
  { name: 'stealth-playwright-mcp', version: '0.1.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(t => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: zodToJsonSchema(t.inputSchema),
  })),
}));

// Coerce common LLM-mistake arg shapes into what our schemas expect.
// Claude sometimes calls with field names from older/other MCPs (ref, selector)
// or stringly-typed numbers ("3000" instead of 3000). Fix before validation.
function coerceArgs(name, a) {
  if (!a || typeof a !== 'object') return a;
  const out = { ...a };
  // element-target tools accept `ref` or `selector` as aliases for `target`
  if (out.target == null) {
    if (typeof out.ref === 'string') out.target = out.ref;
    else if (typeof out.selector === 'string') out.target = out.selector;
    // Last resort: Claude sometimes passes ONLY `element` (the human-readable
    // description) and forgets to pass a selector. Use it as target so the
    // call doesn't fail at schema validation — the handler may still throw on
    // a bad CSS selector, but at least it gets to try.
    else if (typeof out.element === 'string') out.target = out.element;
  }
  // browser_evaluate: upstream uses `function` (a JS function body); Claude
  // often calls it with `expression` (a raw expression string). Wrap an
  // expression into an IIFE-style function body so the handler can run it.
  if (name === 'browser_evaluate' && out.function == null && typeof out.expression === 'string') {
    out.function = `() => (${out.expression})`;
  }
  // browser_wait_for: time as numeric string -> number
  if (name === 'browser_wait_for' && typeof out.time === 'string') {
    const n = Number(out.time);
    if (Number.isFinite(n)) out.time = n;
  }
  // browser_wait_for: schema says SECONDS, handler does time * 1000. But
  // Claude reliably calls it with milliseconds (3000 meaning 3 sec) because
  // every JS timing API on earth is ms. Heuristic: anything ≥ 1000 is almost
  // certainly ms-by-mistake — divide back to seconds. Real "wait 1000 sec"
  // (~17 min) is never what anyone wants; capping at 60s upper bound.
  if (name === 'browser_wait_for' && typeof out.time === 'number') {
    if (out.time >= 1000) out.time = out.time / 1000;
    if (out.time > 60) out.time = 60;
  }
  // browser_file_upload: path (singular) or string -> paths array
  if (name === 'browser_file_upload') {
    if (out.paths == null && typeof out.path === 'string') out.paths = [out.path];
    else if (typeof out.paths === 'string') out.paths = [out.paths];
    else if (Array.isArray(out.path) && out.paths == null) out.paths = out.path;
  }
  return out;
}

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs } = req.params;
  const args = coerceArgs(name, rawArgs);
  // Summarize args for logs (truncate long strings — URLs / selectors only)
  const argSummary = (() => {
    try {
      const a = args || {};
      if (a.url) return `url=${String(a.url).slice(0, 100)}`;
      if (a.target) return `target="${String(a.target).slice(0, 80)}"`;
      if (a.text) return `text="${String(a.text).slice(0, 60)}"`;
      if (a.key) return `key=${a.key}`;
      if (a.paths) return `paths=[${(a.paths || []).map(p => String(p).slice(-40)).join(', ')}]`;
      if (a.time) return `time=${a.time}s`;
      if (a.function) return `function="${String(a.function).slice(0, 80).replace(/\n/g, ' ')}"`;
      return JSON.stringify(a).slice(0, 120);
    } catch { return ''; }
  })();
  const t0 = Date.now();
  mcpLog(`→ ${name} ${argSummary}`);

  const tool = TOOLS.find(t => t.name === name);
  if (!tool) {
    mcpLog(`✗ ${name} unknown tool`);
    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  }
  let parsed;
  try { parsed = tool.inputSchema.parse(args || {}); }
  catch (e) {
    mcpLog(`✗ ${name} bad args: ${e.message}`);
    return { content: [{ type: 'text', text: `Invalid arguments for ${name}: ${e.message}` }], isError: true };
  }
  const handler = handlers[name];
  if (!handler) {
    mcpLog(`✗ ${name} no handler`);
    return { content: [{ type: 'text', text: `No handler for tool: ${name}` }], isError: true };
  }
  try {
    const result = await handler(parsed);
    mcpLog(`✓ ${name} (${Date.now() - t0}ms)`);
    if (result && typeof result === 'object' && Array.isArray(result.content)) return result;
    return { content: [{ type: 'text', text: String(result) }] };
  } catch (e) {
    mcpLog(`✗ ${name} threw (${Date.now() - t0}ms): ${e.message.slice(0, 200)}`);
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
});

// ─── Process lifecycle ────────────────────────────────────────────────
// Clean up the browser on any path out: signal, parent disconnect (stdin
// EOF), uncaught exception. Without this, a crashed MCP client orphans the
// chromium process tree.
let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[stealth-playwright-mcp] shutting down (${reason})`);
  await closeBrowser();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
// stdin EOF means the parent (MCP client) closed the pipe — typical when
// the client process exits without sending SIGTERM.
process.stdin.on('end', () => shutdown('stdin-end'));
process.on('uncaughtException', (err) => {
  console.error('[stealth-playwright-mcp] uncaught:', err);
  shutdown('uncaught');
});

const transport = new StdioServerTransport();
await server.connect(transport);
mcpLog('[stealth-playwright-mcp] ready');
