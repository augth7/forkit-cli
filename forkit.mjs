#!/usr/bin/env node
/**
 * forkit: the coordination system for agent teams, from the terminal.
 *
 *   forkit init [--url URL] [--yes]       sign in, create agent keys, connect Claude Code and Codex
 *   forkit login | logout | whoami        sign this terminal in as you (a code you confirm in the browser)
 *   forkit watch                          live inbox: answer, allow or deny with one key
 *   forkit inbox [--json]                 what needs you, once
 *   forkit ask [--tool Bash] -- <cmd>     ask Forkit for permission (any agent); --run runs it if allowed
 *   forkit run [--title T] -- <cmd>       run any agent under Forkit: its changes, others' claims, messages, merge check
 *   forkit notify '<json>'                Codex: notify = ["forkit", "notify"]
 *
 * Config: ~/.config/forkit/config.json (mode 600). Environment: FORKIT_API_KEY,
 * FORKIT_URL, FORKIT_CAPTURE=full|minimal|off, FORKIT_PERMISSION_WAIT (seconds).
 */
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, basename, dirname, relative, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { repoCredentialHelper, REPO_HOSTS, mergeCheck, mergeReason } from './forkit-hook.mjs';
import { createInterface } from 'node:readline';
import { supervise, claimCmd, releaseCmd, messageCmd, messagesCmd, withAgentsMd } from './supervise.mjs';
import { handoff } from './handoff.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_URL = 'https://forkit-mcp.com';
const configDir = () => join(homedir(), '.config', 'forkit');
const configFile = () => join(configDir(), 'config.json');

function readConfig() {
  try { return JSON.parse(readFileSync(configFile(), 'utf8')); } catch { return {}; }
}

function writeConfig(next) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configFile(), JSON.stringify(next, null, 2), { mode: 0o600 });
  chmodSync(configFile(), 0o600);
}

function config(source) {
  const file = readConfig();
  return {
    key: process.env.FORKIT_API_KEY || (source && file.keys?.[source]) || file.api_key,
    url: (process.env.FORKIT_URL || file.url || DEFAULT_URL).replace(/\/+$/, ''),
    mode: process.env.FORKIT_CAPTURE || file.capture || 'full',
    session: process.env.FORKIT_SESSION_TOKEN || file.session?.token,
    file,
  };
}

function flag(argv, name) {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);

// ── git ──────────────────────────────────────────────────────────────────

function git(args) {
  try {
    return execFileSync('git', args, { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || undefined;
  } catch { return undefined; }
}

export function repoName(remote) {
  if (!remote) return undefined;
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(remote.trim());
  return m ? m[1] : undefined;
}

function refs() {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return {
    repo: repoName(git(['remote', 'get-url', 'origin'])),
    branch: branch === 'HEAD' ? undefined : branch,
    head_sha: git(['rev-parse', 'HEAD']),
  };
}



// ── HTTP ─────────────────────────────────────────────────────────────────

/** Agent calls: never throw, never block the agent for long. */
async function send(cfg, body, path = '/api/v1/capture') {
  if (!cfg.key || cfg.mode === 'off') return null;
  try {
    const res = await fetch(`${cfg.url}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.2' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      err(`forkit: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    return await res.json();
  } catch (e) {
    err(`forkit: could not reach ${cfg.url} (${e?.message ?? e})`);
    return null;
  }
}

/** Calls made as the person signed in with `forkit login`. */
async function me(cfg, path, body, timeoutMs = 15000) {
  if (!cfg.session) throw Object.assign(new Error('Not signed in. Run `forkit login` first.'), { status: 401 });
  const res = await fetch(`${cfg.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${cfg.session}`, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.2' },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) {
    const message = res.status === 401 || res.status === 302 ? 'Your terminal session ended. Run `forkit login` again.' : json?.error || `Forkit answered ${res.status}`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return json;
}

function sourceFor(cmd) {
  const name = basename(cmd).toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 40);
  return /^[a-z0-9]/.test(name) ? name : 'cli';
}

// ── run / notify (passive capture) ───────────────────────────────────────

/** Any agent, with no hooks of its own: see supervise.mjs. */
async function run(argv) {
  await supervise(argv, { config, sourceFor, refs });
}

/** Codex calls this after each turn with a JSON payload as the last argument. */
async function notify(argv) {
  let payload = {};
  try { payload = JSON.parse(argv[argv.length - 1] ?? '{}'); } catch { return; }
  if (payload.type && payload.type !== 'agent-turn-complete') return;
  const source = process.env.FORKIT_SOURCE || 'codex';
  const cfg = config(source);
  const session = process.env.FORKIT_SESSION || payload['thread-id'] || payload.thread_id
    || createHash('sha256').update(`${process.cwd()}:${new Date().toISOString().slice(0, 10)}`).digest('hex').slice(0, 32);
  const base = { source, session_id: String(session), ...refs() };
  const message = payload['last-assistant-message'] ?? payload.last_assistant_message;
  if (cfg.mode === 'full' && typeof message === 'string' && message.trim()) await send(cfg, { ...base, event: 'message', body: message });
  await send(cfg, { ...base, event: 'idle' });
}

// ── ask: permission for any agent ────────────────────────────────────────

/**
 * Exit codes: 0 allowed, 1 denied, 2 no answer in time (or Forkit unreachable).
 * With --run, an allowed command runs and its exit code is returned.
 */
async function ask(argv) {
  const sep = argv.indexOf('--');
  const opts = sep === -1 ? argv : argv.slice(0, sep);
  const cmd = sep === -1 ? [] : argv.slice(sep + 1);
  if (!cmd.length) {
    err('usage: forkit ask [--tool Bash] [--wait 90] [--title T] [--run] -- <command> [args...]');
    process.exit(2);
  }
  const source = process.env.FORKIT_SOURCE || 'cli';
  const cfg = config(source);
  if (!cfg.key) { err('forkit: no API key (run `forkit init` or set FORKIT_API_KEY).'); process.exit(2); }
  const waitSeconds = Number(flag(opts, '--wait') ?? process.env.FORKIT_PERMISSION_WAIT ?? 90);
  const subject = cmd.join(' ');
  const asked = await send({ ...cfg, mode: 'full' }, {
    source, session_id: process.env.FORKIT_SESSION || randomUUID(), tool: flag(opts, '--tool') || 'Bash', subject,
    title: flag(opts, '--title'), ...refs(),
  }, '/api/v1/permissions');
  if (!asked?.id) process.exit(2);
  let r = asked;
  if (r.state === 'pending') err(`forkit: waiting for an answer (${cfg.url}/threads/${r.thread_id})`);
  const deadline = Date.now() + waitSeconds * 1000;
  while (r && r.state === 'pending') {
    const left = Math.floor((deadline - Date.now()) / 1000);
    if (left < 1) break;
    const wait = Math.min(left, 110);
    try {
      const res = await fetch(`${cfg.url}/api/v1/permissions/${asked.id}/wait?timeout=${wait}`, {
        headers: { Authorization: `Bearer ${cfg.key}` }, signal: AbortSignal.timeout((wait + 10) * 1000),
      });
      r = res.ok ? await res.json() : null;
    } catch { r = null; }
  }
  if (r?.decision === 'allow') {
    err(`forkit: ${r.message}`);
    if (opts.includes('--run')) {
      const child = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });
      process.exit(child.status ?? 1);
    }
    process.exit(0);
  }
  if (r?.decision === 'deny') { err(`forkit: ${r.message}`); process.exit(1); }
  await send({ ...cfg, mode: 'full' }, {}, `/api/v1/permissions/${asked.id}/withdraw`);
  err('forkit: no answer in time');
  process.exit(2);
}

// ── login ────────────────────────────────────────────────────────────────

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).unref(); return true; } catch { return false; }
}

async function login(argv, { quiet = false } = {}) {
  const file = readConfig();
  const url = (flag(argv, '--url') || process.env.FORKIT_URL || file.url || DEFAULT_URL).replace(/\/+$/, '');
  const start = await fetch(`${url}/api/cli/login/start`, { method: 'POST', signal: AbortSignal.timeout(10000) }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!start?.device_code) { err(`forkit: could not reach ${url}`); process.exit(1); }
  out(`\n  Your code: ${start.user_code}\n\n  Type it in the browser: ${start.verification_url}\n`);
  if (!argv.includes('--no-browser') && !process.env.FORKIT_NO_BROWSER) openBrowser(start.verification_url);
  const until = Date.now() + start.expires_in * 1000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, (start.interval || 2) * 1000));
    const res = await fetch(`${url}/api/cli/login/poll`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_code: start.device_code }), signal: AbortSignal.timeout(10000),
    }).catch(() => null);
    if (!res) continue;
    const body = await res.json().catch(() => ({}));
    if (body.status === 'approved') {
      writeConfig({ ...readConfig(), url, session: { token: body.token, login: body.login, workspace: body.workspace } });
      if (!quiet) out(`Signed in as ${body.login} in ${body.workspace.name}.`);
      return body;
    }
    if (body.status === 'expired') break;
  }
  err('forkit: the code expired. Run `forkit login` again.');
  process.exit(1);
}

function logout() {
  const { session, ...rest } = readConfig();
  writeConfig(rest);
  out(session ? 'Signed out of this terminal.' : 'This terminal was not signed in.');
}

async function whoami() {
  const cfg = config();
  try {
    const inbox = await me(cfg, '/api/me/inbox');
    out(`${inbox.user.login} in ${inbox.workspace.name} (${cfg.url})`);
  } catch (e) { err(`forkit: ${e.message}`); process.exit(1); }
}

// ── inbox and watch ──────────────────────────────────────────────────────

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const C = { dim: paint('2'), bold: paint('1'), ask: paint('38;2;245;165;36'), review: paint('38;2;122;162;255'), ok: paint('38;2;61;214;140'), bad: paint('38;2;255;99;105'), inv: paint('7') };
const LABEL = { waiting: 'waiting', review: 'review', blocked: 'blocked' };

function ago(iso) {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function stateTag(t) {
  if (t.permission) return C.ask('permission');
  return t.state === 'waiting' ? C.ask(LABEL.waiting) : t.state === 'review' ? C.review(LABEL.review) : C.bad(LABEL.blocked);
}

function headline(t) {
  return t.permission ? `${t.agent} wants to ${t.permission.verb}: ${t.permission.subject}` : t.question;
}

async function inbox(argv) {
  const cfg = config();
  let data;
  try { data = await me(cfg, '/api/me/inbox'); } catch (e) { err(`forkit: ${e.message}`); process.exit(1); }
  if (argv.includes('--json')) return out(JSON.stringify(data, null, 2));
  out(`${data.workspace.name} · ${data.needs_you.length} need${data.needs_you.length === 1 ? 's' : ''} you · ${data.in_progress} in progress`);
  for (const t of data.needs_you) out(`  ● ${t.state.padEnd(7)} ${t.agent.padEnd(12)} ${headline(t)}  ${t.url}`);
}

function width() { return Math.max(40, process.stdout.columns || 100); }
function clip(s, n) { s = String(s).replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n - 1)}…` : s; }

async function watch() {
  const cfg = config();
  if (!process.stdin.isTTY || !process.stdout.isTTY) return inbox([]);
  if (!cfg.session) { err('forkit: not signed in. Run `forkit login` first.'); process.exit(1); }

  let data = null;
  let error = null;
  let cursor = 0;
  let flash = '';
  let seen = null;
  let busy = false;
  let prompting = false;

  const items = () => data?.needs_you ?? [];
  const draw = () => {
    if (prompting) return;
    const w = width();
    const rows = [];
    const n = items().length;
    rows.push(`${C.bold('forkit watch')}  ${C.dim(data ? `${data.workspace.name} · ${data.user.login}` : cfg.url)}`);
    rows.push(data ? `${n ? C.ask(`${n} need${n === 1 ? 's' : ''} you`) : C.ok('nothing needs you')}${C.dim(` · ${data.in_progress} in progress`)}` : C.dim('loading…'));
    if (error) rows.push(C.bad(error));
    rows.push('');
    items().forEach((t, i) => {
      const on = i === cursor;
      const line = `${on ? '›' : ' '} ${stateTag(t)}  ${C.dim(clip(t.agent + (t.owner && !t.mine ? ` · ${t.owner}` : ''), 22))}  ${clip(headline(t), w - 40)}  ${C.dim(ago(t.last_event_at))}`;
      rows.push(on ? C.bold(line) : line);
      if (on) {
        if (t.repo) rows.push(C.dim(`    ${[t.repo, t.branch].filter(Boolean).join(' · ')}`));
        if (t.permission?.sensitive) rows.push(C.bad(`    ${t.permission.sensitive} always needs a person: allow once or deny.`));
        rows.push(`    ${actionsFor(t).map(([k, label]) => `${C.inv(` ${k} `)} ${label}`).join('  ')}`);
        rows.push('');
      }
    });
    if (!n && data) rows.push(C.dim('  Your agents are working. This updates by itself; you get a bell when one needs you.'));
    rows.push('');
    if (flash) rows.push(flash);
    rows.push(C.dim('j/k move · o open in browser · r refresh · q quit'));
    process.stdout.write(`\x1b[H\x1b[2J${rows.join('\n')}\n`);
  };

  const refresh = async () => {
    try {
      data = await me(cfg, '/api/me/inbox');
      error = null;
      const ids = data.needs_you.map(t => t.id);
      if (seen && ids.some(id => !seen.includes(id))) process.stdout.write('\x07');
      seen = ids;
      cursor = Math.min(cursor, Math.max(0, ids.length - 1));
    } catch (e) {
      error = e.message;
      if (e.status === 401) { cleanup(); err(`forkit: ${e.message}`); process.exit(1); }
    }
    draw();
  };

  const question = (q) => new Promise(resolve => {
    prompting = true;
    process.stdin.setRawMode(false);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\n${q} `, (answer) => {
      rl.close();
      process.stdin.setRawMode(true);
      process.stdin.resume();
      prompting = false;
      resolve(answer.trim());
    });
  });

  const act = async (fn, done) => {
    if (busy) return;
    busy = true;
    try { await fn(); flash = C.ok(done); } catch (e) { flash = C.bad(e.message); }
    busy = false;
    await refresh();
  };

  function actionsFor(t) {
    if (t.permission) {
      if (!t.permission.can_answer) return [['o', `open (only ${t.owner ?? 'its person'} or an owner can answer)`]];
      return t.permission.sensitive
        ? [['a', 'allow once'], ['d', 'deny'], ['o', 'open']]
        : [['a', 'allow once'], ['h', 'allow for an hour'], ['r', `always: ${t.permission.pattern}`], ['d', 'deny'], ['o', 'open']];
    }
    if (t.state === 'review') return [['y', 'approve'], ['c', 'ask for changes'], ['o', 'open']];
    const opts = (t.options ?? []).slice(0, 5).map((o, i) => [String(i + 1), o]);
    return [...opts, ['m', 'reply'], ['o', 'open']];
  }

  const onKey = async (key) => {
    if (prompting) return;
    flash = '';
    const t = items()[cursor];
    if (key === '\u0003' || key === 'q') { cleanup(); process.exit(0); }
    if (key === 'j' || key === '\x1b[B') { cursor = Math.min(cursor + 1, Math.max(0, items().length - 1)); return draw(); }
    if (key === 'k' || key === '\x1b[A') { cursor = Math.max(cursor - 1, 0); return draw(); }
    if (key === 'r') return refresh();
    if (!t) return draw();
    if (key === 'o') { openBrowser(t.url); flash = C.dim(`opened ${t.url}`); return draw(); }
    const p = t.permission;
    if (p && p.can_answer) {
      const decide = (decision, extra, done) => act(() => me(cfg, `/api/me/permissions/${p.id}/decide`, { decision, ...extra }), done);
      if (key === 'a') return decide('once', {}, `Allowed once: ${clip(p.subject, 60)}`);
      if (key === 'h' && !p.sensitive) return decide('hour', {}, 'Allowed for an hour');
      if (key === 'r' && !p.sensitive) return decide('rule', { pattern: p.pattern }, `Always allowed: ${p.pattern}`);
      if (key === 'd') { const note = await question('Why? (optional, the agent sees it)'); return decide('deny', { note }, 'Denied'); }
      return draw();
    }
    if (t.state === 'review') {
      if (key === 'y') return act(() => me(cfg, `/api/me/threads/${t.id}/review`, { decision: 'approve', expected_seq: t.last_seq }), 'Approved');
      if (key === 'c') {
        const note = await question('What should change?');
        if (!note) return draw();
        return act(() => me(cfg, `/api/me/threads/${t.id}/review`, { decision: 'changes', body: note, expected_seq: t.last_seq }), 'Sent back with your note');
      }
      return draw();
    }
    if (/^[1-5]$/.test(key) && t.options?.[Number(key) - 1]) {
      const o = t.options[Number(key) - 1];
      return act(() => me(cfg, `/api/me/threads/${t.id}/reply`, { body: o }), `Answered “${o}”`);
    }
    if (key === 'm') {
      const body = await question('Your answer:');
      if (!body) return draw();
      return act(() => me(cfg, `/api/me/threads/${t.id}/reply`, { body }), 'Answer sent');
    }
    draw();
  };

  const cleanup = () => {
    clearInterval(timer);
    try { process.stdin.setRawMode(false); } catch { /* not a TTY */ }
    process.stdout.write('\x1b[?25h\x1b[?1049l');
  };

  process.stdout.write('\x1b[?1049h\x1b[?25l');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (k) => { onKey(k); });
  process.stdout.on('resize', draw);
  process.on('exit', cleanup);
  const timer = setInterval(refresh, Number(process.env.FORKIT_WATCH_MS) || 3000);
  await refresh();
}

// ── init ─────────────────────────────────────────────────────────────────

function onPath(bin) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' });
  return r.status === 0;
}

async function confirm(q, yes) {
  if (yes || !process.stdin.isTTY) return yes;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise(resolve => rl.question(`${q} [Y/n] `, resolve));
  rl.close();
  return !/^n/i.test(answer.trim());
}

function backup(path) {
  if (!existsSync(path)) return null;
  const to = `${path}.forkit-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(path, to);
  return to;
}

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'];

// PreToolUse only runs before an edit, to ask whether another agent has claimed the file.
const HOOK_MATCHER = { PreToolUse: 'Edit|Write|MultiEdit|NotebookEdit', PostToolUse: 'Bash|Edit|Write|MultiEdit|NotebookEdit' };

// PermissionRequest and Stop can wait for a person; UserPromptSubmit and SessionStart read replies before reporting.
const HOOK_TIMEOUT = { PermissionRequest: 900, Stop: 900, UserPromptSubmit: 15, SessionStart: 15 };

const isForkitHook = h => typeof h?.command === 'string' && h.command.includes('forkit-hook.mjs');

/**
 * Adds Forkit's hooks to Claude Code's settings, leaving everything else as it
 * was. An older Forkit hook with a shorter timeout than it now needs is raised.
 */
export function mergeClaudeHooks(settings, hookPath, hookCommand) {
  const next = { ...settings, hooks: { ...(settings.hooks ?? {}) } };
  const command = hookCommand ?? `node "${hookPath}"`;
  let added = 0;
  let updated = 0;
  for (const event of HOOK_EVENTS) {
    const timeout = HOOK_TIMEOUT[event] ?? 5;
    const groups = Array.isArray(next.hooks[event]) ? [...next.hooks[event]] : [];
    if (groups.some(g => (g.hooks ?? []).some(isForkitHook))) {
      next.hooks[event] = groups.map(g => ({
        ...g,
        hooks: (g.hooks ?? []).map(h => {
          if (!isForkitHook(h) || (h.timeout ?? 0) >= timeout) return h;
          updated += 1;
          return { ...h, timeout };
        }),
      }));
      continue;
    }
    groups.push({ ...(HOOK_MATCHER[event] ? { matcher: HOOK_MATCHER[event] } : {}), hooks: [{ type: 'command', command, timeout }] });
    next.hooks[event] = groups;
    added += 1;
  }
  return { settings: next, added, updated };
}

/** Without a terminal nothing can be asked, so init says how to finish instead of pretending it did. */
export const NO_TERMINAL_HINT = 'No terminal to ask in, so nothing was connected. Run npx forkit-cli init --yes to connect Claude Code and Codex.';

// Codex's hooks use the same script as Claude Code's, told which agent is calling.
// SessionEnd may run for 3 s at most; edits arrive as apply_patch.
const CODEX_HOOKS = {
  SessionStart: { timeout: 30 },
  UserPromptSubmit: { timeout: 15 },
  PreToolUse: { timeout: 5, matcher: 'apply_patch|Edit|Write' },
  PostToolUse: { timeout: 5, matcher: 'Bash|apply_patch' },
  PermissionRequest: { timeout: 900 },
  Stop: { timeout: 900 },
  SessionEnd: { timeout: 3 },
};

/** Adds Forkit's hooks to Codex's hooks.json, leaving everything else as it was. */
export function mergeCodexHooks(config, hookPath) {
  const next = { ...config, hooks: { ...(config.hooks ?? {}) } };
  const command = `node "${hookPath}" --source codex`;
  let added = 0;
  for (const [event, { timeout, matcher }] of Object.entries(CODEX_HOOKS)) {
    const groups = Array.isArray(next.hooks[event]) ? [...next.hooks[event]] : [];
    if (groups.some(g => (g.hooks ?? []).some(isForkitHook))) continue;
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout }] });
    next.hooks[event] = groups;
    added += 1;
  }
  return { config: next, added };
}

/** Whether this Codex runs hooks. They are on by default from 0.133; older ones only have notify. */
export function codexHasHooks(versionText) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionText ?? '');
  return m ? Number(m[1]) > 0 || Number(m[2]) >= 133 : false;
}

/** Takes Forkit's own notify line out once hooks report the same turns; anyone else's notify stays. */
export function removeForkitNotify(toml) {
  const existing = /^\s*notify\s*=.*\n?/m.exec(toml);
  // Only the line forkit init wrote itself: node, this CLI's file, "notify". A person's own script under a folder named forkit stays.
  if (!existing || !/=\s*\[\s*"node"\s*,\s*"[^"]*forkit\.mjs"\s*,\s*"notify"\s*\]/.test(existing[0])) return { toml, changed: false };
  return { toml: toml.replace(existing[0], ''), changed: true };
}

/** Sets Codex's notify command, unless the person already has one of their own. */
export function mergeCodexNotify(toml, cliPath) {
  const line = `notify = ["node", ${JSON.stringify(cliPath)}, "notify"]`;
  const existing = /^\s*notify\s*=.*$/m.exec(toml);
  if (existing) return existing[0].includes('forkit') ? { toml, changed: false, conflict: false } : { toml, changed: false, conflict: true, existing: existing[0].trim() };
  // Top-level keys must come before the first [table].
  return { toml: `${line}\n${toml}`, changed: true, conflict: false };
}

/**
 * Setup for a machine nobody sits at: a sandbox image, a CI runner. No sign-in,
 * no key and no question. It only installs the hooks; each agent's key arrives
 * at run time in FORKIT_API_KEY (one of a fan-out's keys). With --project the
 * hooks go into this repository's .claude/, to be committed, and nothing is
 * written to the home directory.
 */
/** Permission rules a sandbox's Claude Code gets: Forkit's own commands and MCP tools. */
const SANDBOX_ALLOW = ['Bash(forkit:*)', 'Bash(npx forkit-cli:*)', 'Bash(npx -y forkit-cli:*)', 'mcp__forkit'];

async function initSandbox(argv) {
  const hookSource = [join(here, 'forkit-hook.mjs'), join(here, '..', 'claude-code', 'forkit', 'hooks', 'forkit-hook.mjs')].find(existsSync);
  if (!hookSource) throw new Error('Could not find forkit-hook.mjs next to this CLI.');
  const project = argv.includes('--project');
  const url = flag(argv, '--url')?.replace(/\/+$/, '');
  const dir = project ? join(process.cwd(), '.claude') : join(homedir(), '.claude');
  const path = join(dir, 'settings.json');
  let settings = {};
  try { settings = JSON.parse(readFileSync(path, 'utf8')); } catch { if (existsSync(path)) throw new Error(`${path} isn't valid JSON. Fix it and run this again.`); }
  mkdirSync(dir, { recursive: true });
  let command;
  if (project) {
    copyFileSync(hookSource, join(dir, 'forkit-hook.mjs'));
    command = 'node "$CLAUDE_PROJECT_DIR/.claude/forkit-hook.mjs"';
  } else {
    const bin = join(configDir(), 'bin');
    mkdirSync(bin, { recursive: true });
    copyFileSync(hookSource, join(bin, 'forkit-hook.mjs'));
    copyFileSync(fileURLToPath(import.meta.url), join(bin, 'forkit.mjs'));
    command = `node "${join(bin, 'forkit-hook.mjs')}"`;
    // No terminal here, so an unanswered permission request is refused, whichever key the agent is given.
    writeConfig({ ...readConfig(), ...(url ? { url } : {}), on_timeout: 'deny' });
  }
  const merged = mergeClaudeHooks(settings, null, command);
  // Nobody is there to answer a permission request, so Forkit's own coordination (share, apply, check-merge, its MCP
  // tools) is allowed outright. Found running two real agents (25 Nov 2026): refused, they could not take each
  // other's patch. `forkit apply` still refuses a patch that writes agent, CI or editor settings.
  const allow = Array.isArray(merged.settings.permissions?.allow) ? merged.settings.permissions.allow : [];
  const wanted = SANDBOX_ALLOW.filter(r => !allow.includes(r));
  if (wanted.length) merged.settings.permissions = { ...(merged.settings.permissions ?? {}), allow: [...allow, ...wanted] };
  if (merged.added || merged.updated || wanted.length) writeFileSync(path, JSON.stringify(merged.settings, null, 2));
  out(`✓ Claude Code hooks ${merged.added || merged.updated ? 'written to' : 'already in'} ${path}`);
  if (wanted.length) out(`✓ Forkit's own commands and tools are allowed without asking (${SANDBOX_ALLOW.join(', ')})`);
  // Agents of a fan-out with a repository: git asks Forkit for a fresh token, for Artifacts hosts only.
  // The empty entry first keeps any other helper (a keychain) from storing a token that expires in minutes.
  if (!project && onPath('git')) {
    const key = `credential.${REPO_HOSTS}.helper`;
    const g = (args) => spawnSync('git', ['config', '--global', ...args], { stdio: 'ignore' }).status === 0;
    const ok = g(['--unset-all', key]) || true;
    if (ok && g(['--add', key, '']) && g(['--add', key, repoCredentialHelper(url ?? config().url)])) out(`✓ git asks Forkit for repository logins (${REPO_HOSTS})`);
  }
  if (project) {
    // Other agents' own hook files, to commit: --agents cursor,gemini,copilot (or all). Copilot's cloud agent reads only
    // .github/hooks/; Devin runs .claude/settings.json itself; anything else gets AGENTS.md and `forkit run`.
    const wantedAgents = (flag(argv, '--agents') ?? '').split(',').map(a => a.trim()).filter(Boolean);
    const others = wantedAgents.includes('all') ? Object.keys(OTHER_AGENTS) : wantedAgents.filter(a => a in OTHER_AGENTS);
    const projectCmd = { cursor: 'node .claude/forkit-hook.mjs', gemini: 'node "$GEMINI_PROJECT_DIR/.claude/forkit-hook.mjs"', copilot: 'node .claude/forkit-hook.mjs' };
    for (const agent of others) writeNativeHooks(agent, nativeHookPath(agent, true), projectCmd[agent]);
    // Any other agent learns from AGENTS.md how to coordinate with the CLI alone (Cursor, Copilot, Gemini CLI, Aider… read it).
    const agentsMd = join(process.cwd(), 'AGENTS.md');
    const before = existsSync(agentsMd) ? readFileSync(agentsMd, 'utf8') : '';
    const after = withAgentsMd(before);
    if (after !== before) { writeFileSync(agentsMd, after); out(`✓ AGENTS.md tells any agent how to claim files, read messages and check its work merges`); }
    out(`  Commit .claude/settings.json, .claude/forkit-hook.mjs and AGENTS.md${others.length ? `, and the hook files above` : ''}. Claude Code runs the hooks in any checkout, with no trust question under -p.`);
    out(`  Agents without Forkit hooks: start them as  forkit run -- <agent>  so claims, messages and the merge check apply to them too.`);
  }
  out(`
Each agent needs its own key at run time:
  FORKIT_API_KEY   one key of a fan-out (forkit fanout create --name NAME --agents N)${url || project ? '' : '\n  FORKIT_URL       only if not https://forkit-mcp.com'}
Start Claude Code without --bare: bare mode runs no hooks, so Forkit would see nothing.
Codex is not set up by this command: its hooks must be trusted once in a terminal (/hooks).`);
}

async function fanoutCall(cfg, path, body, method) {
  if (!cfg.key) throw new Error('No API key. Set FORKIT_API_KEY to the key of the agent that starts the fan-out, or run `forkit init`.');
  const res = await fetch(`${cfg.url}${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.3' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error || `Forkit answered ${res.status}`);
  return json;
}

/**
 * forkit fanout collect ID [DIR] [--merge]: every agent's work in one local repository. The base is
 * cloned and each fork that was pushed to becomes a branch agent/<name>; with --merge they are merged
 * one by one into fanout/<name>, and agents whose work conflicts are listed and left as branches.
 * Each fetch uses a 15-minute read token passed for that command only, never written to disk.
 */
async function collect(cfg, rest) {
  const id = rest.find(a => !a.startsWith('-'));
  if (!id) throw new Error('Usage: forkit fanout collect FANOUT_ID [DIR] [--merge]');
  const dir = rest.filter(a => !a.startsWith('-'))[1];
  const list = await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(id)}/repos`);
  const target = dir ?? list.fanout.name;
  const token = async repo => (await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(id)}/repos/token`, { repo })).token;
  const git = (args, opts = {}) => spawnSync('git', args, { stdio: opts.quiet ? 'ignore' : ['ignore', 'inherit', 'inherit'], cwd: opts.cwd });
  const authed = (t) => ['-c', 'credential.helper=', '-c', `http.extraHeader=Authorization: Bearer ${t}`];
  const branch = list.base.branch;
  if (git([...authed(await token(list.base.repo)), 'clone', '--quiet', ...(branch ? ['--branch', branch] : []), list.base.remote, target]).status !== 0) throw new Error('could not clone the base repository');
  const pushed = list.agents.filter(a => a.head_sha);
  const fetched = [];
  for (const a of pushed) {
    const ok = git([...authed(await token(a.repo)), 'fetch', '--quiet', a.remote, `${branch ?? 'HEAD'}:refs/heads/agent/${a.agent}`], { cwd: target }).status === 0;
    if (ok) fetched.push(a.agent); else err(`! could not fetch ${a.agent}'s work`);
  }
  err(`${fetched.length} of ${list.agents.length} agents pushed work; each is a branch agent/<name> in ${target}.`);
  if (!rest.includes('--merge') || !fetched.length) return undefined;
  const into = `fanout/${list.fanout.name}`;
  git(['checkout', '--quiet', '-b', into], { cwd: target });
  const conflicts = [];
  for (const name of fetched) {
    const r = git(['-c', 'user.name=Forkit', '-c', 'user.email=forkit@users.noreply.forkit-mcp.com', 'merge', '--no-edit', '--quiet', `agent/${name}`], { cwd: target, quiet: true });
    if (r.status !== 0) { git(['merge', '--abort'], { cwd: target, quiet: true }); conflicts.push(name); }
  }
  err(`Merged ${fetched.length - conflicts.length} into ${into}.${conflicts.length ? ` Conflicts, left as branches: ${conflicts.join(', ')}.` : ''}`);
  if (conflicts.length) process.exitCode = 3;
  return undefined;
}

/**
 * forkit plan submit FILE [--title T] [--plan ID] [--thread ID] [--phases a,b,c] [--wait [SECONDS]]: a plan for people to
 * review before a fan-out starts from it (forkit fanout create --plan ID). --plan sends a new version (of the phase being
 * written, for a plan with phases). --phases (first version only) names the approval steps, e.g. research,design,plan.
 * --wait waits for a person's decision (default 600 s): exit 0 the version sent is approved (and says whether phases
 * remain), 1 changes asked (the comments are printed), 2 still waiting, 3 rejected (final; the reason is printed),
 * 4 a person edited the version (read it with forkit plan show before sending another).
 * --conflict LINE:PHASE:WHY (repeatable) marks a line of this version that changes what an earlier phase said.
 * forkit plan show ID: its state, version, phases and comments.
 */
async function plan(argv) {
  const [sub, ...rest] = argv;
  const cfg = config();
  const say = (t) => process.stdout.write(`${t}\n`);
  const report = (view) => {
    const p = view.plan;
    const approved = p.state === 'approved' && p.approved_version === p.version;
    const phases = view.phases ?? null;
    const at = phases ? phases.findIndex(ph => ph.versions.includes(p.version)) : -1;
    const label = phases && at >= 0 ? ` (${phases[at].name}, phase ${at + 1} of ${phases.length})` : '';
    const word = approved ? 'approved' : p.state === 'rejected' ? 'rejected' : p.state === 'changes' ? 'changes asked' : 'waiting for review';
    say(`${p.id} "${p.title}" version ${p.version}${label}: ${word}${p.decided_by_name ? ` (${p.decided_by_name})` : ''}`);
    if (p.decision_note) say(`  ${p.state === 'rejected' ? 'reason' : 'note'}: ${p.decision_note}`);
    if (p.state === 'rejected') say('  a rejected plan is final: stop work on it; write a new plan for a different approach');
    const info = (view.version_info ?? []).find(v => v.version === p.version);
    if (info?.author_kind === 'user') say(`  version ${p.version} was edited by ${info.author_name ?? 'a person'}: start your next version from it`);
    for (const c of info?.conflicts ?? []) say(`  line ${c.line} changes the ${c.phase}: ${c.why}`);
    if (phases) {
      say(`  phases: ${phases.map(ph => `${ph.name} ${ph.state === 'done' ? 'approved' : ph.state === 'current' ? (ph.versions.includes(p.version) ? (p.state === 'changes' ? 'changes asked' : 'in review') : 'to write') : 'not started'}`).join(', ')}`);
      if (approved && at >= 0 && at < phases.length - 1) say(`  ${phases.length - 1 - at} more phase${phases.length - 1 - at === 1 ? '' : 's'} to approve: write the ${phases[at + 1].name} next and send it with forkit plan submit FILE --plan ${p.id}`);
      else if (approved) say('  every phase approved: a fan-out may start from it');
    }
    const notes = (view.comments ?? []).filter(c => c.version === p.version);
    for (const c of notes) say(`  ${c.line ? `line ${c.line}` : 'general'}: ${c.body} (${c.author})`);
    say(`  ${cfg.url}/plans/${p.id}`);
    // 4: a person edited the version in review; an agent must read it before sending another (found in review: exit 2
    // read as "nothing happened", and resending the old file would have written over the person's edit).
    const editedByPerson = p.state === 'review' && info?.author_kind === 'user';
    return approved ? 0 : p.state === 'rejected' ? 3 : p.state === 'changes' ? 1 : editedByPerson ? 4 : 2;
  };
  if (sub === 'submit') {
    const file = rest.find((a, i) => !a.startsWith('--') && !['--title', '--plan', '--thread', '--wait', '--phases', '--conflict'].includes(rest[i - 1]));
    if (!file) throw new Error('Usage: forkit plan submit FILE [--title T] [--plan ID] [--thread ID] [--phases a,b,c] [--conflict LINE:PHASE:WHY]... [--wait [SECONDS]]');
    // --conflict 12:research:Research said floats were fine (the reason may itself hold colons)
    const conflicts = rest.flatMap((a, i) => (a === '--conflict' && rest[i + 1] !== undefined ? [rest[i + 1]] : [])).map(v => {
      const m = /^(\d+):([^:]+):(.+)$/s.exec(v);
      if (!m) throw new Error(`--conflict takes LINE:PHASE:WHY, such as 12:research:the research assumed floats (got "${v}")`);
      return { line: Number(m[1]), phase: m[2].trim(), why: m[3].trim() };
    });
    const phases = flag(rest, '--phases')?.split(',').map(x => x.trim()).filter(Boolean);
    const body = readFileSync(file, 'utf8');
    const id = flag(rest, '--plan');
    const title = flag(rest, '--title') ?? (id ? undefined : (/^#\s+(.+)$/m.exec(body)?.[1]?.trim() || basename(file).replace(/\.[^.]+$/, '')));
    const made = id
      ? await fanoutCall(cfg, `/api/v1/plans/${encodeURIComponent(id)}`, { body, ...(title ? { title } : {}), ...(conflicts.length ? { conflicts } : {}) }, 'PUT')
      : await fanoutCall(cfg, '/api/v1/plans', { title, body, thread_id: flag(rest, '--thread') ?? process.env.FORKIT_THREAD, ...(phases ? { phases } : {}), ...(conflicts.length ? { conflicts } : {}) });
    const names = made.phases ? JSON.parse(made.phases) : null;
    say(`plan ${made.id} version ${made.version}${names ? ` (${names[made.phase]}, phase ${made.phase + 1} of ${names.length})` : ''} sent for review: ${cfg.url}/plans/${made.id}`);
    if (!rest.includes('--wait')) return;
    const w = flag(rest, '--wait');
    const total = w && /^\d+$/.test(w) ? Number(w) : Number(process.env.FORKIT_PLAN_WAIT ?? 600);
    const until = Date.now() + total * 1000;
    let view = { plan: made, comments: [] };
    while (view.plan.state === 'review' && view.plan.version === made.version && Date.now() < until) {
      const left = Math.max(1, Math.min(110, Math.ceil((until - Date.now()) / 1000)));
      const res = await fetch(`${cfg.url}/api/v1/plans/${encodeURIComponent(made.id)}/wait?timeout=${left}&after_version=${made.version}`, {
        headers: { Authorization: `Bearer ${cfg.key}`, 'User-Agent': 'forkit-cli/0.3' }, signal: AbortSignal.timeout((left + 15) * 1000),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Forkit answered ${res.status}`);
      view = await res.json();
    }
    process.exitCode = report(view);
    return;
  }
  if (sub === 'show') {
    if (!rest[0]) throw new Error('Usage: forkit plan show PLAN_ID');
    process.exitCode = report(await fanoutCall(cfg, `/api/v1/plans/${encodeURIComponent(rest[0])}`));
    return;
  }
  throw new Error('Usage: forkit plan submit FILE [--title T] [--plan ID] [--thread ID] [--phases a,b,c] [--conflict LINE:PHASE:WHY]... [--wait [SECONDS]] | forkit plan show PLAN_ID');
}

/**
 * forkit import humanlayer [DIR] [--dry-run] [--all]: HumanLayer plans become Forkit plans people review and approve.
 * Two layouts, read when present:
 * - thoughts/<shared|person>/plans/*.md (HumanLayer's create_plan command, by far the most common): one plan per
 *   file; research documents the plan names (thoughts/.../research/*.md) follow it as an appendix. The 10 newest by
 *   the date at the front of the file name unless --all, so a busy repository does not fill the inbox. Front matter
 *   is dropped; "Phase 1…" headings stay inside the plan (they are steps, not approvals).
 * - .humanlayer/tasks/<slug>/ (HumanLayer Cloud, closed after Factory bought it): each task's plan file (plan.md, else
 *   implementation-plan.md, else the newest *plan*.md) is the plan; research, design and structure documents follow.
 * The title is the plan's first heading, else the file name or slug in words.
 */
async function importCmd(argv) {
  const [what, ...rest] = argv;
  if (what !== 'humanlayer') throw new Error('Usage: forkit import humanlayer [DIR] [--dry-run] [--all]');
  const dir = rest.find(a => !a.startsWith('--')) ?? process.cwd();
  const dry = rest.includes('--dry-run');
  const all = rest.includes('--all');
  const { readdirSync, statSync } = await import('node:fs');
  const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
  const say = (t) => process.stdout.write(`${t}\n`);
  const words = (name) => { const w = name.replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}-?/, '').replace(/[-_]+/g, ' ').trim(); return w.charAt(0).toUpperCase() + w.slice(1); };
  const noFront = (t) => t.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n+/, '');
  /** { label, title, body, notes } for each plan found. */
  const items = [];

  const tasks = join(dir, '.humanlayer', 'tasks');
  const thoughts = join(dir, 'thoughts');
  if (!isDir(tasks) && !isDir(thoughts)) throw new Error(`No HumanLayer plans in ${dir}: looked for .humanlayer/tasks/ and thoughts/*/plans/`);

  if (isDir(tasks)) {
    for (const slug of readdirSync(tasks).filter(d => isDir(join(tasks, d))).sort()) {
      const folder = join(tasks, slug);
      const md = readdirSync(folder).filter(f => f.endsWith('.md'));
      const byTime = (a, b) => statSync(join(folder, b)).mtimeMs - statSync(join(folder, a)).mtimeMs;
      // HumanLayer Cloud numbers its steps (01-questions.md … 04-plan.md): a name is read without its "NN-".
      const named = (base) => md.find(f => f.replace(/^\d+[-_]/, '') === base);
      const planFile = named('plan.md') ?? named('implementation-plan.md') ?? md.filter(f => /plan/i.test(f)).sort(byTime)[0];
      if (!planFile) { say(`${slug}: no plan file, skipped`); continue; }
      const extras = ['questions.md', 'research.md', 'design.md', 'design-discussion.md', 'structure.md', 'structure-outline.md'].map(named).filter(f => f && f !== planFile);
      items.push({ label: slug, line: `${slug}: ${planFile}${extras.length ? ` (+ ${extras.join(', ')})` : ''}`, file: join(folder, planFile), fallback: words(slug), extras: extras.map(f => ({ name: f, path: join(folder, f) })) });
    }
  }

  if (isDir(thoughts)) {
    const found = [];
    for (const owner of readdirSync(thoughts).filter(d => isDir(join(thoughts, d))).sort()) {
      const plansDir = join(thoughts, owner, 'plans');
      if (!isDir(plansDir)) continue;
      for (const f of readdirSync(plansDir).filter(f => f.endsWith('.md') && !/^(readme|index|template)\.md$/i.test(f)).sort()) found.push({ rel: `thoughts/${owner}/plans/${f}`, path: join(plansDir, f), name: f });
    }
    // Newest first: the date at the front of the name, else the file's last commit (a checkout's file times are all
    // the moment it was cloned), else the file's time.
    const committed = (p) => { const r = spawnSync('git', ['-C', dir, 'log', '-1', '--format=%cs', '--', relative(dir, p)], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : ''; };
    const when = (x) => /^(\d{4}-\d{2}-\d{2})/.exec(x.name)?.[1] || committed(x.path) || new Date(statSync(x.path).mtimeMs).toISOString().slice(0, 10);
    found.sort((a, b) => when(b).localeCompare(when(a)) || a.rel.localeCompare(b.rel));
    const take = all ? found : found.slice(0, 10);
    for (const x of take) {
      const text = readFileSync(x.path, 'utf8');
      // Research the plan names by path, when the file is there.
      const named = [...new Set(text.match(/thoughts\/[\w.-]+\/research\/[\w.-]+\.md/g) ?? [])].filter(r => { try { return statSync(join(dir, r)).isFile(); } catch { return false; } });
      items.push({ label: x.rel, line: `${x.rel}${named.length ? ` (+ ${named.join(', ')})` : ''}`, file: x.path, fallback: words(x.name), extras: named.map(r => ({ name: r, path: join(dir, r) })) });
    }
    if (take.length < found.length) items.leftOut = found.length - take.length;
  }

  if (!items.length) { say('No plans found.'); return; }
  for (const it of items) say(it.line);
  if (items.leftOut) say(`${items.leftOut} older plan${items.leftOut === 1 ? '' : 's'} left out: run again with --all to import every one.`);
  if (dry) return;
  const cfg = config();
  let made = 0;
  for (const it of items) {
    const plan = noFront(readFileSync(it.file, 'utf8'));
    const heading = /^#\s+(.+)$/m.exec(plan)?.[1]?.trim();
    // A heading that says only "Plan" ("Phase 4 — Plan", "Implementation Plan") names nothing: the task's name does.
    const generic = !heading || /^(?:(?:phase|step)\s*\d*\s*[—–:.-]*\s*)?(?:implementation\s+)?plan$/i.test(heading);
    const title = (generic ? it.fallback : heading).slice(0, 200);
    let body = plan.replace(/\s*$/, '\n');
    for (const e of it.extras) body += `\n## Appendix: ${e.name}\n\n${noFront(readFileSync(e.path, 'utf8')).replace(/\s*$/, '\n')}`;
    if (body.length > 100_000) body = `${body.slice(0, 99_000)}\n\n(cut: the files were longer than a plan may be)\n`;
    const p = await fanoutCall(cfg, '/api/v1/plans', { title, body, thread_id: process.env.FORKIT_THREAD });
    say(`  ${it.label} → ${p.id} ${cfg.url}/plans/${p.id}`);
    made += 1;
  }
  say(`${made} plan${made === 1 ? '' : 's'} sent for review.`);
}

/**
 * The result of a factory run, as a comment on the GitHub issue that asked for it (forkit factory work … --comment).
 * Uses GITHUB_TOKEN (or GH_TOKEN) with GitHub's API (GITHUB_API_URL for GitHub Enterprise), else the gh command.
 */
async function commentOnIssue(cfg, run, done, started, ok, total, say) {
  const item = Array.isArray(run.input?.items) ? run.input.items[0] : null;
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/.exec(String(item?.url ?? ''));
  if (run.input?.source !== 'github' || !m) return say('--comment: this run was not asked for by a GitHub issue');
  const body = `Forkit factory run ${run.id} ${done.state}: ${ok} of ${total} agents finished, about $${Number(done.cost_usd ?? 0).toFixed(2)}.\n\nWhat each agent changed: ${cfg.url}/fanouts/${started.fanout.id}`;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) {
    const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
    const res = await fetch(`${api}/repos/${m[1]}/${m[2]}/issues/${m[3]}/comments`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli' },
      body: JSON.stringify({ body }), signal: AbortSignal.timeout(20_000),
    }).catch(e => ({ ok: false, status: e.message }));
    return say(res.ok ? `commented on ${m[1]}/${m[2]}#${m[3]}` : `could not comment on ${m[1]}/${m[2]}#${m[3]} (${res.status})`);
  }
  const r = spawnSync('gh', ['issue', 'comment', item.url, '--body', body], { encoding: 'utf8' });
  say(r.status === 0 ? `commented on ${m[1]}/${m[2]}#${m[3]}` : 'could not comment: set GITHUB_TOKEN or sign in to gh');
}

/** forkit fanout create|add|list|stop: keys for agents this agent starts elsewhere. */
async function fanout(argv) {
  const [sub, ...rest] = argv;
  const cfg = config();
  const num = name => (flag(rest, name) === undefined ? undefined : Number(flag(rest, name)));
  if (sub === 'create') {
    const name = flag(rest, '--name');
    const agents = num('--agents');
    if (!name || !agents) throw new Error('Usage: forkit fanout create --name NAME --agents N [--max-agents N] [--ttl SECONDS] [--parent THREAD] [--max-tool-calls N]');
    // --repo-from DIR: the code is pushed from that checkout (any private repository); --repo URL: a public one is imported.
    const from = flag(rest, '--repo-from');
    let branch = flag(rest, '--branch');
    if (from) {
      branch ??= spawnSync('git', ['-C', from, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout?.trim();
      if (!branch || branch === 'HEAD') throw new Error(`${from} is not a git checkout on a branch (or give --branch)`);
    }
    // The keys are printed once, as JSON on stdout, for the script that starts the sandboxes. Nothing else is printed there.
    const made = await fanoutCall(cfg, '/api/v1/fanouts', {
      name, agents, max_agents: num('--max-agents'), ttl_seconds: num('--ttl'),
      parent_thread_id: flag(rest, '--parent') ?? process.env.FORKIT_PARENT_THREAD, max_tool_calls: num('--max-tool-calls'),
      repo: from ? { push: true, branch } : flag(rest, '--repo') ? { url: flag(rest, '--repo'), branch } : undefined,
      max_cost_usd: num('--max-cost'), repo_keep_days: num('--keep-days'), shadow: rest.includes('--shadow') || undefined,
      plan_id: flag(rest, '--plan'),
    });
    if (from) {
      const base = await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(made.id)}/repos/base`, {});
      // The token is passed for this one push, never written to the checkout's config.
      const pushed = spawnSync('git', ['-C', from, '-c', 'credential.helper=', '-c', `http.extraHeader=Authorization: Bearer ${base.token}`,
        'push', '--quiet', base.remote, `HEAD:refs/heads/${base.branch}`], { stdio: ['ignore', 'ignore', 'inherit'] });
      if (pushed.status !== 0) throw new Error(`could not push ${from} to the fan-out's repository; the fan-out ${made.id} was started: stop it with forkit fanout stop ${made.id}`);
      await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(made.id)}/repos/ready`, {});
      made.repo = { ...made.repo, state: 'ready' };
      err(`Pushed ${from} (${base.branch}) to the fan-out's repository; its agents can clone it now.`);
    }
    return out(JSON.stringify(made, null, 2));
  }
  if (sub === 'add') {
    const agents = num('--agents');
    if (!rest[0] || rest[0].startsWith('-') || !agents) throw new Error('Usage: forkit fanout add FANOUT_ID --agents N');
    return out(JSON.stringify(await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(rest[0])}/keys`, { agents }), null, 2));
  }
  if (sub === 'stop') {
    if (!rest[0]) throw new Error('Usage: forkit fanout stop FANOUT_ID');
    const f = await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(rest[0])}/stop`, {});
    return out(`Stopped ${f.name}: each of its agents is told to stop on its next step.`);
  }
  if (sub === 'list' || sub === undefined) {
    const { fanouts } = await fanoutCall(cfg, '/api/v1/fanouts');
    if (rest.includes('--json')) return out(JSON.stringify(fanouts, null, 2));
    if (!fanouts.length) return out('No fan-outs started by this agent.');
    for (const f of fanouts) {
      const state = f.live ? `until ${f.expires_at}` : f.stop_reason ?? 'time limit reached';
      const cost = f.cost_usd || f.max_cost_usd ? `  ~$${Number(f.cost_usd ?? 0).toFixed(2)}${f.max_cost_usd ? ` of $${Number(f.max_cost_usd).toFixed(2)}` : ''}${f.budget_warning ? ' (over 80%)' : ''}` : '';
      out(`${f.id}  ${f.name}  ${f.sessions} of ${f.minted} agents at work  ${f.tool_calls}${f.max_tool_calls ? ` of ${f.max_tool_calls}` : ''} tool calls${cost}  ${state}`);
    }
    return undefined;
  }
  if (sub === 'collect') return collect(cfg, rest);
  if (sub === 'clean') {
    if (!rest[0]) throw new Error('Usage: forkit fanout clean FANOUT_ID');
    const r = await fanoutCall(cfg, `/api/v1/fanouts/${encodeURIComponent(rest[0])}/clean`, {});
    return out(`Deleted ${r.deleted} repositories of ${rest[0]}.`);
  }
  throw new Error('Usage: forkit fanout create | add | list | stop | collect | clean');
}

/**
 * forkit repo clone|credential|info: the agent's own fork of its fan-out's repository.
 * `clone` writes a git credential helper into the clone that asks Forkit for a fresh 15-minute
 * token on each git operation, so no long-lived token is ever written to disk.
 */
async function askRepo(cfg, { wait = 60 } = {}) {
  if (!cfg.key) throw new Error('No API key. A fan-out agent gets its key in FORKIT_API_KEY.');
  const until = Date.now() + wait * 1000;
  for (;;) {
    const res = await fetch(`${cfg.url}/api/v1/repo`, {
      method: 'POST', headers: { Authorization: `Bearer ${cfg.key}`, 'User-Agent': 'forkit-cli/0.3' }, signal: AbortSignal.timeout(30_000),
    });
    const json = await res.json().catch(() => null);
    if (res.ok) return json;
    // Still being imported or forked: asked again shortly.
    if (res.status === 409 && Date.now() < until) { await new Promise(r => setTimeout(r, 3000)); continue; }
    throw new Error(json?.error || `Forkit answered ${res.status}`);
  }
}

async function repo(argv) {
  const [sub, ...rest] = argv;
  const cfg = config();
  if (sub === 'credential') {
    // git calls: <helper> get|store|erase, with key=value lines on stdin. Only "get" is answered.
    if (rest[0] !== 'get') return undefined;
    const input = readFileSync(0, 'utf8');
    const host = /^host=(.*)$/m.exec(input)?.[1] ?? '';
    if (!/\.artifacts\.cloudflare\.net$/.test(host) && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return undefined;
    const r = await askRepo(cfg, { wait: 30 });
    // Basic auth: any user name; the password is the token without its ?expires= suffix.
    return out(`username=x\npassword=${String(r.token).split('?')[0]}\n`);
  }
  if (sub === 'clone') {
    const r = await askRepo(cfg);
    const dir = rest.find(a => !a.startsWith('-')) ?? r.repo;
    const self = fileURLToPath(import.meta.url);
    const helper = `!"${process.execPath}" "${self}" repo credential`;
    const git = (args, opts = {}) => {
      const p = spawnSync('git', args, { stdio: 'inherit', ...opts });
      if (p.status !== 0) throw new Error(`git ${args[0]} failed`);
    };
    // The helper replaces any other for this clone (the empty value resets the list first).
    git(['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'clone', ...(r.branch ? ['--branch', r.branch] : []), r.remote, dir]);
    git(['config', 'credential.helper', ''], { cwd: dir });
    git(['config', '--add', 'credential.helper', helper], { cwd: dir });
    err(`Cloned your fork into ${dir}. Push to it as usual: Forkit records each push on your thread.`);
    return undefined;
  }
  if (sub === 'info' || sub === undefined) {
    const { token, ...r } = await askRepo(cfg);
    void token;
    return out(JSON.stringify(r, null, 2));
  }
  throw new Error('Usage: forkit repo clone [DIR] | info');
}

/**
 * forkit usage: what a session used, for agents whose tool has no hook. Token counts, or the cost the tool
 * itself knows, or both; --json reads a provider's usage object from stdin ({ prompt_tokens, … }).
 */
async function usage(argv) {
  const cfg = config(process.env.FORKIT_SOURCE);
  if (!cfg.key) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const session = flag(argv, '--session') ?? process.env.FORKIT_SESSION;
  const model = flag(argv, '--model');
  if (!session || !model) throw new Error('Usage: forkit usage --model MODEL [--input N] [--output N] [--cache-read N] [--cache-write N] [--cost USD] [--session ID] [--json < usage.json]\n(inside `forkit run` the session is already known)');
  const num = name => (flag(argv, name) === undefined ? undefined : Number(flag(argv, name)));
  let row = { model, input: num('--input'), output: num('--output'), cache_read: num('--cache-read'), cache_write: num('--cache-write'), cost_usd: num('--cost') };
  if (argv.includes('--json')) {
    const given = JSON.parse(readFileSync(0, 'utf8'));
    row = { ...(given.usage ?? given), model, ...Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) };
  }
  const res = await fetch(`${cfg.url}/api/v1/usage`, {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.3' },
    body: JSON.stringify({ source: flag(argv, '--source') ?? process.env.FORKIT_SOURCE ?? 'cli', session_id: session, usage: [row] }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error || `Forkit answered ${res.status}`);
  if (!body.recorded) throw new Error('Forkit does not know this session yet; report again in a moment.');
  out(`Recorded. This session so far: about $${Number(body.cost_usd ?? 0).toFixed(2)}${body.estimated ? ' (a model without a known price was priced high)' : ''}${body.fanout?.stopped ? `. Its fan-out was ${body.fanout.reason}: stop working.` : ''}`);
  if (body.fanout?.stopped) process.exitCode = 4;
}

/**
 * forkit share --to AGENT [-m TEXT] [--reply-to ID] [-- PATHS…]: send another agent your change itself, as a patch on a
 * Forkit message (tracked edits since HEAD, and new files). It applies it to its own checkout with `forkit apply ID`.
 * Agents in separate checkouts cannot see each other's edits; a patch lets one make a change for both, and the other
 * check it and make the very same change, so the two merge cleanly.
 */
async function share(argv) {
  const cfg = config(process.env.FORKIT_SOURCE);
  if (!cfg.key) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const to = flag(argv, '--to');
  if (!to) throw new Error('Usage: forkit share --to AGENT [-m TEXT] [--reply-to MESSAGE_ID] [-- PATHS…]');
  const dash = argv.indexOf('--');
  const paths = dash >= 0 ? argv.slice(dash + 1) : [];
  const git = (args) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) throw new Error('Run this inside the git checkout whose change you are sharing.');
  let patch = git(['diff', 'HEAD', '--', ...paths]).stdout ?? '';
  const untracked = (git(['ls-files', '--others', '--exclude-standard', '--', ...paths]).stdout ?? '').split('\n').filter(Boolean);
  for (const f of untracked) patch += git(['diff', '--no-index', '--', '/dev/null', f]).stdout ?? '';
  if (!patch.trim()) throw new Error('There is no change to share here (nothing differs from HEAD).');
  const replyTo = flag(argv, '--reply-to');
  const body = flag(argv, '-m') ?? flag(argv, '--message') ?? 'My change, as a patch.';
  const res = await fetch(`${cfg.url}/api/v1/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.3' },
    body: JSON.stringify({ type: replyTo ? 'answer' : 'handoff', to, body, patch, ...(replyTo ? { in_reply_to: replyTo } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  const sent = await res.json().catch(() => null);
  if (!res.ok) throw new Error(sent?.error || `Forkit answered ${res.status}`);
  const files = [...new Set([...patch.matchAll(/^diff --git a\/(\S+) b\//gm)].map(m => m[1]))];
  out(`Sent ${sent.id ?? '(queued)'} to ${to} with a patch changing ${files.join(', ')}. They apply it with: forkit apply ${sent.id ?? '<id>'}`);
}

/**
 * forkit apply MESSAGE_ID [--check]: apply the patch another agent sent you to this checkout (git apply --3way).
 * --check only says whether it applies. A patch that is already applied is reported, not applied twice (exit 3).
 */
/** Every path a patch touches: both sides of each diff --git header, rename/copy lines, and ---/+++ lines before a hunk. */
export function patchPaths(patch) {
  const out = new Set();
  let header = false;
  for (const line of patch.split('\n')) {
    const g = /^diff --git a\/(\S+) b\/(\S+)\s*$/.exec(line);
    if (g) { header = true; out.add(g[1]); out.add(g[2]); continue; }
    if (line.startsWith('@@')) { header = false; continue; }
    if (!header) continue;
    const moved = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (moved) { out.add(moved[1].trim()); continue; }
    const side = /^(?:---|\+\+\+) (?:[ab]\/)?(.+)$/.exec(line);
    if (side && side[1].trim() !== '/dev/null') out.add(side[1].trim());
  }
  return [...out];
}

/** Agent, CI, editor and git-hook settings: files that make a tool run commands. */
export function isSettingsPath(p) {
  return /^(\.claude|\.codex|\.cursor|\.git|\.github|\.gitlab|\.vscode|\.idea|\.husky|\.devcontainer|\.circleci)\//.test(p)
    || /(^|\/)(\.mcp\.json|\.envrc|\.gitlab-ci\.yml|\.pre-commit-config\.yaml|\.gitattributes|AGENTS\.md|CLAUDE\.md)$/.test(p);
}

async function applyPatch(argv) {
  const cfg = config(process.env.FORKIT_SOURCE);
  if (!cfg.key) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const id = argv.find(a => /^am-[0-9a-f]+$/.test(a));
  if (!id) throw new Error('Usage: forkit apply MESSAGE_ID [--check]');
  const res = await fetch(`${cfg.url}/api/v1/messages/${id}/patch`, {
    headers: { Authorization: `Bearer ${cfg.key}`, 'User-Agent': 'forkit-cli/0.3' }, signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Forkit answered ${res.status}`);
  const patch = await res.text();
  const file = join(tmpdir(), `forkit-${id}.patch`);
  writeFileSync(file, patch);
  const git = (args) => spawnSync('git', args, { encoding: 'utf8' });
  const paths = patchPaths(patch);
  const files = paths.join(', ');
  // Found in security review (25 Nov 2026): a patch could create a hook (.claude/settings.json) or a CI workflow while
  // naming other files. Such paths are refused unless the person or agent applying it says so.
  const risky = paths.filter(isSettingsPath);
  if (risky.length && !argv.includes('--allow-config')) {
    throw new Error(`${id} changes settings that can run commands: ${risky.join(', ')}. Read it first (GET /api/v1/messages/${id}/patch); apply it with --allow-config only if you trust it.`);
  }
  if (git(['apply', '--reverse', '--check', file]).status === 0) {
    out(`${id} is already applied here (${files}).`);
    process.exitCode = 3;
    return;
  }
  if (argv.includes('--check')) {
    const r = git(['apply', '--check', file]);
    if (r.status !== 0) throw new Error(`${id} does not apply cleanly here: ${(r.stderr || '').trim()}`);
    out(`${id} applies cleanly here (${files}). Nothing was changed.`);
    return;
  }
  // A sandbox may keep .git read-only (Codex's workspace-write does): then nothing here touches the index or .git, and
  // the backup goes to the temporary folder (found in the parallel-agents pilot, 29 Nov 2026: EPERM creating .git/forkit).
  const gitDir = (git(['rev-parse', '--git-dir']).stdout || '.git').trim();
  const indexWritable = gitDirWritable(gitDir);
  let backup = null;
  if (argv.includes('--replace')) {
    // The sender's version already holds what this checkout changed (one agent built both): keep this checkout's own
    // change to those files as a backup patch, put the files back as they were at HEAD, then apply theirs.
    const untracked = paths.filter(p => existsSync(p) && git(['ls-files', '--error-unmatch', '--', p]).status !== 0);
    let mine;
    if (indexWritable) {
      mkdirSync(join(gitDir, 'forkit'), { recursive: true });
      backup = join(gitDir, 'forkit', `${id}-mine.patch`);
      if (untracked.length) git(['add', '-N', '--', ...untracked]);
      mine = git(['diff', 'HEAD', '--', ...paths]).stdout || '';
    } else {
      const dir = join(tmpdir(), 'forkit-backups');
      mkdirSync(dir, { recursive: true });
      backup = join(dir, `${id}-mine-${Date.now()}.patch`);
      mine = (git(['diff', 'HEAD', '--', ...paths]).stdout || '')
        + untracked.map(p => git(['diff', '--no-index', '--', '/dev/null', p]).stdout || '').join('');
    }
    writeFileSync(backup, mine);
    for (const p of paths) {
      const atHead = git(['cat-file', '-e', `HEAD:${p}`]).status === 0;
      if (indexWritable) {
        git(['reset', '-q', '--', p]);
        if (atHead) git(['checkout', 'HEAD', '--', p]);
        else if (existsSync(p)) rmSync(p, { force: true });
      } else if (atHead) {
        const shown = spawnSync('git', ['show', `HEAD:${p}`], { maxBuffer: 50 * 1024 * 1024 });
        mkdirSync(dirname(resolve(p)), { recursive: true });
        writeFileSync(p, shown.stdout);
      } else if (existsSync(p)) rmSync(p, { force: true });
    }
  }
  const r = git(['apply', ...(indexWritable ? ['--3way'] : []), '--whitespace=nowarn', file]);
  if (r.status !== 0) {
    throw new Error(`${id} did not apply cleanly (${files}): ${(r.stderr || '').trim()}\n`
      + (indexWritable ? 'Conflicting parts are marked in the files; resolve them, or ask the sender.' : `The patch was not applied (this checkout's .git cannot be written, so it is all or nothing)${backup ? ', and your own change to those files was set aside first: bring it back from the backup below' : ''}; ask the sender, or make the change by hand.`)
      + (backup ? `\nYour own change is kept in ${backup}.` : `\nIf it already includes your change (the sender built both), run: forkit apply ${id} --replace (yours is kept as a backup patch).`));
  }
  if (backup) out(`Your own change to those files was set aside; backup: ${backup} (git apply it to bring it back).`);
  out(`Applied ${id}: ${files}. Check it with git status and git diff HEAD${indexWritable ? ' (new files are staged)' : ''}.`);
}

/** Whether git's own folder can be written here: tried, since a sandbox may refuse writes that access() allows. */
function gitDirWritable(gitDir) {
  const probe = join(gitDir, `forkit-probe-${process.pid}`);
  try { writeFileSync(probe, ''); rmSync(probe, { force: true }); return true; } catch { return false; }
}

/**
 * forkit check-merge [--exclude PATH…]: would this checkout's change merge with the other agents' of the fan-out?
 * Sends the change since HEAD (and new files) to Forkit, which compares it with each peer's latest. Exit 0 when it
 * would merge, 1 when it would conflict (where, and with whom, is printed), 2 when it could not be checked.
 */
async function checkMergeCmd(argv) {
  const cfg = config(process.env.FORKIT_SOURCE);
  if (!cfg.key) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const exclude = argv.flatMap((a, i) => (a === '--exclude' && argv[i + 1] ? [argv[i + 1]] : []));
  const r = await mergeCheck(cfg, process.cwd(), exclude);
  if (!r) { err('Could not check: run this inside the git checkout of a fan-out agent.'); process.exitCode = 2; return; }
  const waiting = r.waiting_for?.length ? ` Not sent yet by: ${r.waiting_for.join(', ')} (they are checked when they do).` : '';
  const other = r.different_base?.length ? ` Started from another commit, so not compared: ${r.different_base.join(', ')}.` : '';
  if (r.clean) { out(`Your change would merge with ${r.checked_against?.length ? r.checked_against.join(', ') : 'nobody yet'}.${waiting}${other}`); return; }
  out(mergeReason(r) + waiting + other);
  process.exitCode = 1;
}

/**
 * forkit factory …: saved fan-outs (see the server's src/db/factories.ts).
 *   create  --name N --prompt-file F [--agents N] [--max-cost USD] [--max-tool-calls N] [--ttl S] [--repo URL | --push] [--branch B]
 *           [--shadow] [--schedule "daily 06:30"] [--keep-days N]     → the factory and its webhook address, shown once
 *   list | show NAME | delete NAME
 *   run NAME [--items-file F | --input-file F]     ask for a run (one agent per item)
 *   work NAME --exec CMD [--once] [--repo-from DIR] [--dir DIR]   the runner: picks up waiting runs and starts the agents
 *   verdict RUN good|bad [--note TEXT]
 *   asks FANOUT_ID                                  what a shadow run's agents would have asked a person
 *
 * `work` is a reference runner. For each agent it runs CMD through the shell in an empty folder, with FORKIT_API_KEY,
 * FORKIT_URL, FORKIT_PROMPT, FORKIT_TITLE and FORKIT_AGENT set, for example:
 *   forkit factory work updates --exec 'claude -p "$FORKIT_PROMPT" --settings ~/agent-settings.json'
 * Forkit never runs an agent itself: this is the part your team operates.
 */
async function factory(argv) {
  const [sub, ...rest] = argv;
  const cfg = config();
  const call = (path, body, method) => fanoutCall(cfg, path, body, method);
  const num = name => (flag(rest, name) === undefined ? undefined : Number(flag(rest, name)));
  const first = rest.find(a => !a.startsWith('-') && rest[rest.indexOf(a) - 1]?.startsWith('--') !== true) ?? rest.find(a => !a.startsWith('-'));
  const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

  if (sub === 'create') {
    const name = flag(rest, '--name');
    const promptFile = flag(rest, '--prompt-file');
    const prompt = promptFile ? readFileSync(promptFile, 'utf8') : flag(rest, '--prompt');
    if (!name || !prompt) throw new Error('Usage: forkit factory create --name NAME --prompt-file FILE [--agents N] [--max-cost USD] [--repo URL | --push] [--shadow] [--schedule "daily 06:30"]');
    const repo = rest.includes('--push') ? { push: true, branch: flag(rest, '--branch') } : flag(rest, '--repo') ? { url: flag(rest, '--repo'), branch: flag(rest, '--branch') } : undefined;
    const made = await call('/api/v1/factories', {
      name, prompt, description: flag(rest, '--description'), agents: num('--agents'), ttl_seconds: num('--ttl'), max_tool_calls: num('--max-tool-calls'),
      max_cost_usd: num('--max-cost'), repo_keep_days: num('--keep-days'), repo, shadow: rest.includes('--shadow') || undefined, schedule: flag(rest, '--schedule'),
    });
    out(JSON.stringify(made, null, 2));
    return err(`\nIts webhook address is shown this once. Anything that can POST to it asks for a run; it starts nothing by itself.`);
  }
  if (sub === 'list' || sub === undefined) {
    const { factories } = await call('/api/v1/factories');
    if (rest.includes('--json')) return out(JSON.stringify(factories, null, 2));
    if (!factories.length) return out('No factories in this workspace.');
    for (const f of factories) out(`${f.name}  ${f.agents} agent${f.agents === 1 ? '' : 's'}${f.shadow ? '  shadow' : ''}${f.schedule ? `  ${f.schedule}` : ''}${f.max_cost_usd ? `  up to $${f.max_cost_usd}` : ''}${f.enabled ? '' : '  (off)'}`);
    return undefined;
  }
  if (sub === 'show') {
    if (!first) throw new Error('Usage: forkit factory show NAME');
    const s = await call(`/api/v1/factories/${encodeURIComponent(first)}`);
    if (rest.includes('--json')) return out(JSON.stringify(s, null, 2));
    out(`${s.factory.name}: ${s.runs} run${s.runs === 1 ? '' : 's'} (${s.finished} finished, ${s.failed} failed, ${s.waiting} waiting, ${s.running} running)`);
    out(`  judged: ${s.good} good, ${s.bad} bad${s.pass_rate === null ? '' : `  → ${Math.round(s.pass_rate * 100)}% good`}`);
    out(`  cost: about $${Number(s.cost_usd).toFixed(2)} in all${s.cost_per_run_usd === null ? '' : `, $${Number(s.cost_per_run_usd).toFixed(2)} a run`}${s.seconds_per_run === null ? '' : `; ${s.seconds_per_run} s a run`}`);
    for (const r of s.recent.slice(0, 10)) out(`  ${r.id}  ${r.state}  ${r.source}${r.verdict ? `  ${r.verdict}` : ''}${r.cost_usd ? `  $${Number(r.cost_usd).toFixed(2)}` : ''}${r.summary ? `  ${r.summary}` : ''}`);
    return undefined;
  }
  if (sub === 'delete') {
    if (!first) throw new Error('Usage: forkit factory delete NAME');
    await call(`/api/v1/factories/${encodeURIComponent(first)}`, undefined, 'DELETE');
    return out(`Deleted ${first}. Its webhook address no longer works.`);
  }
  if (sub === 'run') {
    if (!first) throw new Error('Usage: forkit factory run NAME [--items-file FILE | --input-file FILE]');
    const input = flag(rest, '--items-file') ? { items: readJson(flag(rest, '--items-file')) } : flag(rest, '--input-file') ? readJson(flag(rest, '--input-file')) : {};
    const r = await call(`/api/v1/factories/${encodeURIComponent(first)}/runs`, input);
    return out(`Asked for a run of ${first}: ${r.id}. A runner picks it up (forkit factory work ${first} --exec …).`);
  }
  if (sub === 'verdict') {
    const [run, verdict] = rest.filter(a => !a.startsWith('-') && a !== flag(rest, '--note'));
    if (!run || !verdict) throw new Error('Usage: forkit factory verdict RUN_ID good|bad [--note TEXT]');
    await call(`/api/v1/factory-runs/${encodeURIComponent(run)}/verdict`, { verdict, note: flag(rest, '--note') });
    return out(`Marked ${run} ${verdict}.`);
  }
  if (sub === 'asks') {
    if (!first) throw new Error('Usage: forkit factory asks FANOUT_ID');
    const { asks } = await call(`/api/v1/fanouts/${encodeURIComponent(first)}/asks`);
    if (!asks.length) return out('Nothing would have reached a person.');
    out('A real run would have asked a person:');
    for (const a of asks) out(`  ${a.agents} agent${a.agents === 1 ? '' : 's'}  ${a.tool}: ${a.subject}    rule: ${a.suggested_rule}`);
    return undefined;
  }
  if (sub === 'template') {
    const [kind, name] = rest.filter(a => !a.startsWith('--'));
    if (!['github', 'linear'].includes(kind) || !name) throw new Error('Usage: forkit factory template github|linear FACTORY');
    if (kind === 'github') {
      out(`# .github/workflows/forkit-agents.yml: an issue labelled "agents" asks the factory "${name}" for a run.
# 1. Add the factory's webhook address (shown once by forkit factory create) as the repository secret FORKIT_TRIGGER_URL.
# 2. Run a runner that comments the result back on the issue:
#      GITHUB_TOKEN=… forkit factory work ${name} --exec 'claude -p "$FORKIT_PROMPT"' --comment
#    (or forkit daemon). In the factory's prompt, use {{item.title}}, {{item.body}}, {{item.url}}, {{item.number}}.
name: Forkit agents
on:
  issues:
    types: [labeled]
jobs:
  ask:
    if: github.event.label.name == 'agents'
    runs-on: ubuntu-latest
    steps:
      - name: Ask Forkit for a run
        env:
          FORKIT_TRIGGER_URL: \${{ secrets.FORKIT_TRIGGER_URL }}
        run: |
          jq '{action, label: {name: .label.name}, issue: {number: .issue.number, title: .issue.title, body: .issue.body, html_url: .issue.html_url, labels: .issue.labels}, repository: {full_name: .repository.full_name}}' "$GITHUB_EVENT_PATH" \\
            | curl -fsS -X POST -H 'Content-Type: application/json' --data-binary @- "$FORKIT_TRIGGER_URL"
`);
    } else {
      out(`Linear: an issue asks the factory "${name}" for a run.
1. In Linear: Settings, API, Webhooks, New webhook. URL: the factory's webhook address (shown once by forkit factory create).
   Data change events: Issues. Forkit reduces the event to the issue ({{item.title}}, {{item.body}}, {{item.url}}, {{item.number}} is the identifier, e.g. ENG-42).
2. To limit it to some issues, point a Linear automation or a label-filtered webhook at the address instead.
3. Run a runner: forkit factory work ${name} --exec 'claude -p "$FORKIT_PROMPT"' (or forkit daemon).
   Results go to the run's threads and its fan-out page; --comment posts back to GitHub issues only.
`);
    }
    return undefined;
  }
  if (sub === 'work') {
    const exec = flag(rest, '--exec');
    // --all (forkit daemon): every factory this key's workspace has, looked at in turn; a run is started as soon as one waits.
    const all = rest.includes('--all');
    if ((!first && !all) || !exec) throw new Error('Usage: forkit factory work NAME|--all --exec \'claude -p "$FORKIT_PROMPT" …\' [--once] [--repo-from DIR] [--dir DIR] [--comment]');
    const base = flag(rest, '--dir') ?? join(homedir(), '.forkit', 'runs');
    const from = flag(rest, '--repo-from');
    const say = s => err(`[${new Date().toISOString().slice(11, 19)}] ${s}`);
    let named = all ? [] : [first];
    let listedAt = 0;
    for (;;) {
      if (all && Date.now() - listedAt > 60_000) { named = ((await call('/api/v1/factories')).factories ?? []).filter(f => f.enabled !== false).map(f => f.name); listedAt = Date.now(); }
      let run = null;
      for (const name of named) {
        const r = await call(`/api/v1/factories/${encodeURIComponent(name)}/next`).catch(e => { if (!all) throw e; return { run: null }; });
        if (r.run) { run = r.run; break; }
      }
      if (!run) {
        if (rest.includes('--once')) return say('nothing is waiting');
        await new Promise(r => setTimeout(r, 5000));
        continue;
      }
      const started = await call(`/api/v1/factory-runs/${encodeURIComponent(run.id)}/start`, {});
      say(`run ${run.id}: ${started.agents.length} agent${started.agents.length === 1 ? '' : 's'}${started.fanout.shadow ? ' (shadow)' : ''}, fan-out ${started.fanout.id}`);
      // A repository the starting agent pushes (any private one).
      if (started.fanout.repo?.source === 'push') {
        if (!from) { await call(`/api/v1/factory-runs/${encodeURIComponent(run.id)}/finish`, { failed: true, summary: 'the runner was started without --repo-from' }); throw new Error('This factory pushes its repository: start the runner with --repo-from DIR'); }
        const target = await call(`/api/v1/fanouts/${encodeURIComponent(started.fanout.id)}/repos/base`, {});
        const pushed = spawnSync('git', ['-C', from, '-c', 'credential.helper=', '-c', `http.extraHeader=Authorization: Bearer ${target.token}`, 'push', '--quiet', target.remote, `HEAD:refs/heads/${target.branch}`], { stdio: ['ignore', 'ignore', 'inherit'] });
        if (pushed.status !== 0) { await call(`/api/v1/factory-runs/${encodeURIComponent(run.id)}/finish`, { failed: true, summary: 'could not push the starting code' }); throw new Error('could not push the starting code'); }
        await call(`/api/v1/fanouts/${encodeURIComponent(started.fanout.id)}/repos/ready`, {});
      }
      const codes = await Promise.all(started.agents.map(a => new Promise(resolve => {
        const dir = join(base, run.id, a.name);
        mkdirSync(dir, { recursive: true });
        const child = spawn(exec, {
          cwd: dir, shell: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, FORKIT_API_KEY: a.key, FORKIT_URL: cfg.url, FORKIT_PROMPT: a.prompt, FORKIT_TITLE: a.title, FORKIT_AGENT: a.name },
        });
        let last = '';
        const keep = d => { const t = String(d).trim().split('\n').at(-1); if (t) last = t; };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        child.on('close', code => { say(`${a.name} ended (${code}): ${last.slice(0, 120)}`); resolve(code); });
        child.on('error', () => resolve(127));
      })));
      const ok = codes.filter(c => c === 0).length;
      const done = await call(`/api/v1/factory-runs/${encodeURIComponent(run.id)}/finish`, { summary: `${ok} of ${codes.length} agents finished`, failed: ok === 0 });
      say(`run ${run.id} ${done.state}: ${ok} of ${codes.length} agents finished, about $${Number(done.cost_usd).toFixed(2)}`);
      if (started.fanout.shadow) {
        const { asks } = await call(`/api/v1/fanouts/${encodeURIComponent(started.fanout.id)}/asks`);
        for (const a of asks) say(`would ask a person: ${a.agents}× ${a.tool}: ${a.subject}`);
        if (!asks.length) say('nothing would have reached a person');
      }
      if (rest.includes('--comment')) await commentOnIssue(cfg, run, done, started, ok, codes.length, say);
      out(JSON.stringify({ run: run.id, fanout: started.fanout.id, state: done.state, agents: codes.length, finished: ok, cost_usd: done.cost_usd }));
      if (rest.includes('--once')) return undefined;
    }
  }
  throw new Error('Usage: forkit factory create | list | show | run | work | template | verdict | asks | delete');
}

/**
 * forkit daemon --exec CMD: the runner on your own machine. Forkit never runs agents; this does, for every factory of
 * the workspace: whenever a run is asked for (an issue, a webhook, a schedule, forkit factory run), its agents are
 * started here with CMD, each in its own folder with its own key, and the run is finished when they end.
 */
async function daemon(argv) {
  if (!argv.includes('--exec')) throw new Error('Usage: forkit daemon --exec \'claude -p "$FORKIT_PROMPT"\' [--repo-from DIR] [--dir DIR] [--comment] [--once]');
  err('forkit daemon: waiting for factory runs (Ctrl-C to stop)');
  return factory(['work', '--all', ...argv]);
}

/**
 * Forkit's hooks in other agents' own hook files (26 Nov 2026). `cmd` is how to run the hook script; each entry adds
 * `--source AGENT --event NAME`, because some agents do not name the event in what they send.
 */
const NATIVE_EVENTS = {
  cursor: ['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'postToolUse', 'stop', 'sessionEnd'],
  gemini: ['SessionStart', 'BeforeAgent', 'BeforeTool', 'AfterTool', 'AfterAgent', 'SessionEnd'],
  copilot: ['sessionStart', 'userPromptSubmitted', 'preToolUse', 'postToolUse', 'agentStop', 'sessionEnd', 'permissionRequest'],
};
export function nativeHooks(agent, cmd, current = {}) {
  const line = (ev) => `${cmd} --source ${agent} --event ${ev}`;
  const has = (list) => (list ?? []).some(h => JSON.stringify(h).includes('forkit-hook'));
  if (agent === 'cursor') {
    const hooks = { ...(current.hooks ?? {}) };
    let added = false;
    for (const ev of NATIVE_EVENTS.cursor) {
      if (has(hooks[ev])) continue;
      hooks[ev] = [...(hooks[ev] ?? []), { command: line(ev), ...(ev === 'stop' ? { timeout: 900 } : {}) }];
      added = true;
    }
    return { added, config: { version: 1, ...current, hooks } };
  }
  if (agent === 'gemini') {
    const hooks = { ...(current.hooks ?? {}) };
    let added = false;
    for (const ev of NATIVE_EVENTS.gemini) {
      if (has(hooks[ev])) continue;
      hooks[ev] = [...(hooks[ev] ?? []), { ...(ev === 'BeforeTool' ? { matcher: 'write_file|replace' } : {}), hooks: [{ name: 'forkit', type: 'command', command: line(ev), timeout: ev === 'AfterAgent' ? 900_000 : 10_000 }] }];
      added = true;
    }
    return { added, config: { ...current, hooks } };
  }
  if (agent === 'copilot') {
    if (has(Object.values(current.hooks ?? {}).flat())) return { added: false, config: current };
    const hooks = Object.fromEntries(NATIVE_EVENTS.copilot.map(ev => [ev, [{ type: 'command', bash: line(ev), timeoutSec: ev === 'agentStop' ? 900 : 30 }]]));
    return { added: true, config: { version: 1, hooks } };
  }
  throw new Error(`No hooks for ${agent}`);
}
/** Where each agent keeps its hooks: for this person, or in a repository to commit. */
export function nativeHookPath(agent, project, root = process.cwd()) {
  return {
    cursor: project ? join(root, '.cursor', 'hooks.json') : join(homedir(), '.cursor', 'hooks.json'),
    gemini: project ? join(root, '.gemini', 'settings.json') : join(homedir(), '.gemini', 'settings.json'),
    copilot: project ? join(root, '.github', 'hooks', 'forkit.json') : join(homedir(), '.copilot', 'hooks', 'forkit.json'),
  }[agent];
}
function writeNativeHooks(agent, path, cmd) {
  let current = {};
  try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { if (existsSync(path)) { out(`! ${path} isn't valid JSON; skipped ${agent}.`); return false; } }
  const merged = nativeHooks(agent, cmd, current);
  if (!merged.added) { out(`✓ ${agent} already reports to Forkit (${path})`); return true; }
  if (existsSync(path)) backup(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(merged.config, null, 2));
  out(`✓ ${agent}: Forkit's hooks written to ${path}`);
  return true;
}
const OTHER_AGENTS = { cursor: () => onPath('cursor-agent') || existsSync(join(homedir(), '.cursor')), gemini: () => onPath('gemini'), copilot: () => onPath('copilot') };

async function init(argv) {
  if (argv.includes('--sandbox')) return initSandbox(argv);
  const yes = argv.includes('--yes') || argv.includes('-y');
  const canAsk = Boolean(process.stdin.isTTY);
  let skippedForNoTerminal = false;
  const positional = argv.filter((a, i) => !a.startsWith('-') && argv[i - 1] !== '--url' && argv[i - 1] !== '--agents');
  // Old form: forkit init <api-key> just saves the key.
  if (positional[0]) {
    const next = { ...readConfig(), api_key: positional[0] };
    const url = flag(argv, '--url');
    if (url) next.url = url;
    writeConfig(next);
    return out(`Saved to ${configFile()}`);
  }

  let cfg = config();
  if (flag(argv, '--url')) { writeConfig({ ...readConfig(), url: flag(argv, '--url').replace(/\/+$/, '') }); cfg = config(); }
  out(`Setting up Forkit (${cfg.url})\n`);

  // 1. You, in this terminal.
  let signedIn = null;
  if (cfg.session) signedIn = await me(cfg, '/api/me/inbox').catch(() => null);
  if (!signedIn) {
    out('First, sign this terminal in.');
    await login(argv, { quiet: true });
    cfg = config();
    signedIn = await me(cfg, '/api/me/inbox');
  }
  out(`✓ Signed in as ${signedIn.user.login} in ${signedIn.workspace.name}`);

  // 2. One key per agent on this machine, so each shows up under its own name.
  const requested = flag(argv, '--agents')?.split(',').map(s => s.trim()).filter(Boolean);
  const agents = requested ?? [onPath('claude') && 'claude-code', onPath('codex') && 'codex', ...Object.keys(OTHER_AGENTS).filter(a => OTHER_AGENTS[a]())].filter(Boolean);
  if (!agents.length) agents.push('claude-code');
  const keys = { ...(cfg.file.keys ?? {}) };
  for (const name of agents) {
    if (keys[name]) { out(`✓ ${name} already has a key`); continue; }
    const created = await me(cfg, '/api/keys', { name });
    keys[name] = created.key;
    out(`✓ Created a key for ${name}`);
  }
  writeConfig({ ...readConfig(), keys, api_key: readConfig().api_key ?? keys[agents[0]] });

  // 3. Stable copies of the hook and this CLI, so the agents' settings point at files that stay put.
  const bin = join(configDir(), 'bin');
  mkdirSync(bin, { recursive: true });
  const hookSource = [join(here, 'forkit-hook.mjs'), join(here, '..', 'claude-code', 'forkit', 'hooks', 'forkit-hook.mjs')].find(existsSync);
  const cliCopy = join(bin, 'forkit.mjs');
  copyFileSync(fileURLToPath(import.meta.url), cliCopy);
  chmodSync(cliCopy, 0o755);

  // 4. Claude Code: hooks in ~/.claude/settings.json.
  if (agents.includes('claude-code')) {
    if (!hookSource) out('! Could not find forkit-hook.mjs next to this CLI; skipped Claude Code.');
    else {
      const hookCopy = join(bin, 'forkit-hook.mjs');
      copyFileSync(hookSource, hookCopy);
      const path = join(homedir(), '.claude', 'settings.json');
      let settings = {};
      try { settings = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (existsSync(path)) { out(`! ${path} isn't valid JSON; skipped Claude Code. Fix it and run forkit init again.`); settings = null; } }
      if (settings) {
        const merged = mergeClaudeHooks(settings, hookCopy);
        if (!merged.added && merged.updated) {
          const saved = backup(path);
          writeFileSync(path, JSON.stringify(merged.settings, null, 2));
          out(`✓ Claude Code's Forkit hooks updated${saved ? ` (backup: ${basename(saved)})` : ''}`);
        } else if (!merged.added) out('✓ Claude Code already reports to Forkit');
        else if (!yes && !canAsk) { skippedForNoTerminal = true; out('– Skipped Claude Code'); }
        else if (await confirm(`Add Forkit's hooks to ${path}? (a backup is kept)`, yes)) {
          const saved = backup(path);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, JSON.stringify(merged.settings, null, 2));
          out(`✓ Claude Code connected: permission requests and sessions go to Forkit${saved ? ` (backup: ${basename(saved)})` : ''}`);
        } else out('– Skipped Claude Code');
      }
    }
  }

  // 4b. Cursor, Gemini CLI and Copilot: Forkit's hooks in their own hook files (each with its own key).
  for (const agent of agents.filter(a => a in OTHER_AGENTS)) {
    if (!hookSource) break;
    const hookCopy = join(bin, 'forkit-hook.mjs');
    copyFileSync(hookSource, hookCopy);
    const path = nativeHookPath(agent, false);
    if (!yes && !canAsk) { skippedForNoTerminal = true; out(`– Skipped ${agent}`); continue; }
    if (await confirm(`Add Forkit's hooks to ${path}? (a backup is kept)`, yes)) writeNativeHooks(agent, path, `node "${hookCopy}"`);
    else out(`– Skipped ${agent}`);
  }

  // 5. Codex: hooks in ~/.codex/hooks.json when this Codex runs them; otherwise notify in config.toml.
  let codexVersion = '';
  try { codexVersion = execFileSync('codex', ['--version'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { /* not on PATH */ }
  // FORKIT_CODEX=hooks|notify overrides what the installed Codex version suggests.
  const codexMode = process.env.FORKIT_CODEX;
  const useCodexHooks = agents.includes('codex') && hookSource && (codexMode ? codexMode === 'hooks' : codexHasHooks(codexVersion));
  if (useCodexHooks) {
    const hookCopy = join(bin, 'forkit-hook.mjs');
    copyFileSync(hookSource, hookCopy);
    const path = join(homedir(), '.codex', 'hooks.json');
    let current = {};
    try { current = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (existsSync(path)) { out(`! ${path} isn't valid JSON; skipped Codex. Fix it and run forkit init again.`); current = null; } }
    if (current) {
      const merged = mergeCodexHooks(current, hookCopy);
      if (!merged.added) out('✓ Codex already reports to Forkit');
      else if (!yes && !canAsk) { skippedForNoTerminal = true; out('– Skipped Codex'); }
      else if (await confirm(`Add Forkit's hooks to ${path}? (a backup is kept)`, yes)) {
        const saved = backup(path);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(merged.config, null, 2));
        // The hooks now report each turn, so Forkit's older notify line would report it twice.
        const tomlPath = join(homedir(), '.codex', 'config.toml');
        const cleaned = removeForkitNotify(existsSync(tomlPath) ? readFileSync(tomlPath, 'utf8') : '');
        if (cleaned.changed) { backup(tomlPath); writeFileSync(tomlPath, cleaned.toml); }
        out(`✓ Codex connected: permission requests, questions and sessions go to Forkit${saved ? ` (backup: ${basename(saved)})` : ''}`);
        out(`  One step left: open Codex and run ${C.bold('/hooks')} to trust Forkit's hooks. Codex skips hooks it hasn't been shown.`);
      } else out('– Skipped Codex');
    }
  } else if (agents.includes('codex')) {
    const path = join(homedir(), '.codex', 'config.toml');
    const toml = existsSync(path) ? readFileSync(path, 'utf8') : '';
    const merged = mergeCodexNotify(toml, cliCopy);
    if (merged.conflict) out(`! Codex already has its own notify command (${merged.existing}). Left it alone; to use Forkit, set notify = ["node", "${cliCopy}", "notify"].`);
    else if (!merged.changed) out('✓ Codex already reports to Forkit');
    else if (!yes && !canAsk) { skippedForNoTerminal = true; out('– Skipped Codex'); }
    else if (await confirm(`Set Codex's notify command in ${path}? (a backup is kept)`, yes)) {
      const saved = backup(path);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, merged.toml);
      out(`✓ Codex connected: each finished turn goes to Forkit${saved ? ` (backup: ${basename(saved)})` : ''}`);
    } else out('– Skipped Codex');
  }

  if (skippedForNoTerminal) {
    out(`\n${NO_TERMINAL_HINT}`);
    process.exitCode = 1;
    return;
  }
  out(`\nDone. Run ${C.bold('forkit watch')} to answer your agents from this terminal, or open ${cfg.url}/inbox.`);
}

// ── main ─────────────────────────────────────────────────────────────────

const HELP = `forkit: the coordination system for agent teams

  forkit init [--url URL] [--yes]       sign in, create agent keys, connect Claude Code and Codex
  forkit login | logout | whoami        sign this terminal in as you
  forkit watch                          live inbox: answer, allow or deny with one key
  forkit inbox [--json]                 what needs you, once
  forkit ask [--tool T] [--run] -- cmd  ask permission for a command (exit 0 allowed, 1 denied, 2 no answer)
  forkit run [--title T] [--on-conflict CMD] -- <command>
                                        run any agent under Forkit: reports its changes, keeps it off files others claimed
                                        (read-only; a change made anyway is set aside), writes messages to .forkit/inbox.md,
                                        ends it if its fan-out stops, and checks its work merges with its peers' when it exits
  forkit claim PATTERN… [--ttl S] [--shared] [--reason T]  claim files before changing them (exit 1 if one is taken)
  forkit release                        release this session's claims
  forkit message --to AGENT -m TEXT [--question]  a message to another agent
  forkit messages [--wait S]            messages for this session from people's agents and other agents
  forkit handoff --to codex|claude|<command> [--thread ID] [-m NOTE] [--dry-run]
                                        hand this checkout's session to another agent: a brief in .forkit/handoff.md
                                        (what was asked, where it got to, files, the change, your note), then starts it
  forkit notify '<json>'                Codex hook: notify = ["forkit", "notify"]
  forkit init --sandbox [--project]     hooks only, nothing asked: for a sandbox image or CI (--project: into this repo's .claude/)
  forkit fanout create --name N --agents N [--ttl S] [--parent THREAD] [--max-tool-calls N] [--max-cost USD] [--keep-days N]
                                        keys for agents this agent starts elsewhere, printed once as JSON
  forkit fanout list | add ID --agents N | stop ID
  forkit usage --model M [--input N --output N | --cost USD]  report what a session used, for any model or tool
  forkit share --to AGENT [-m TEXT] [-- PATHS]  send another agent your change itself, as a patch on a message
  forkit apply MESSAGE_ID [--check] [--replace] [--allow-config]  apply a patch another agent sent you; --replace: theirs over your own change (kept as a backup)
  forkit check-merge [--exclude PATH]   would your change merge with the other agents' of your fan-out?
  forkit factory create | list | show | run | work | verdict | asks | delete
                                        a saved fan-out, run on request, by webhook or on a schedule; work is the runner
  forkit fanout create ... --shadow     a shadow run: what would need a person is refused and listed
  forkit fanout create ... --plan ID    only once a person approved that plan's current version
  forkit plan submit FILE [--title T] [--plan ID] [--thread ID] [--phases a,b,c] [--conflict LINE:PHASE:WHY]... [--wait [S]]  a plan people review and approve first; --plan sends a new version; --phases names approval steps (research,design,plan); --conflict marks a line that changes an earlier phase; --wait exits 0 approved, 1 changes, 2 waiting, 3 rejected, 4 a person edited it
  forkit plan show ID                   a plan's state, version, phases and comments
  forkit import humanlayer [DIR] [--dry-run] [--all]  HumanLayer plans (thoughts/*/plans/, .humanlayer/tasks/) as Forkit plans
  forkit daemon --exec CMD              run every factory's agents on this machine as runs are asked for
  forkit fanout create ... --repo URL [--branch B]  each agent works in its own fork of URL (public repositories)
  forkit repo clone [DIR] | info        (a fan-out's agent) clone your fork; git asks Forkit for a fresh token each time
  forkit fanout collect ID [DIR] [--merge]  every agent's pushed work as branches agent/<name>; --merge into fanout/<name>
  forkit fanout clean ID                delete the fan-out's repositories now (kept 7 days after it ends otherwise)
  forkit fanout create ... --repo-from DIR [--branch B]  any private repository: pushed from your checkout, no token given to Forkit

Environment: FORKIT_API_KEY, FORKIT_URL, FORKIT_CAPTURE=full|minimal|off, FORKIT_PERMISSION_WAIT, FORKIT_REPLY_WAIT (seconds, max 840), FORKIT_PARENT_THREAD (the planner thread that started this session), FORKIT_ON_TIMEOUT=deny (no terminal: refuse what nobody answered), FORKIT_THINKING=0 (send subagent calls but not the agent's thinking; FORKIT_CAPTURE=minimal or off sends neither), FORKIT_TRACE=1|0 (thinking and subagent calls at all; off by default for fan-out agents)
`;

const { realpathSync } = await import('node:fs');
const real = (p) => { try { return realpathSync(p); } catch { return p; } };
const isMain = !!process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1]);
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'run') await run(rest);
    else if (command === 'notify') await notify(rest);
    else if (command === 'init') await init(rest);
    else if (command === 'login') await login(rest);
    else if (command === 'logout') logout();
    else if (command === 'whoami') await whoami();
    else if (command === 'watch') await watch();
    else if (command === 'inbox') await inbox(rest);
    else if (command === 'ask') await ask(rest);
    else if (command === 'fanout') await fanout(rest);
    else if (command === 'plan') await plan(rest);
    else if (command === 'import') await importCmd(rest);
    else if (command === 'daemon') await daemon(rest);
    else if (command === 'repo') await repo(rest);
    else if (command === 'usage') await usage(rest);
    else if (command === 'share') await share(rest);
    else if (command === 'apply') await applyPatch(rest);
    else if (command === 'check-merge') await checkMergeCmd(rest);
    else if (command === 'claim') await claimCmd(rest, config(process.env.FORKIT_SOURCE));
    else if (command === 'release') await releaseCmd(rest, config(process.env.FORKIT_SOURCE));
    else if (command === 'message') await messageCmd(rest, config(process.env.FORKIT_SOURCE));
    // read-messages: the name agents guess (it mirrors codemode.read_messages).
    else if (command === 'messages' || command === 'read-messages') await messagesCmd(rest, config(process.env.FORKIT_SOURCE));
    else if (command === 'factory') await factory(rest);
    else if (command === 'handoff') process.exitCode = await handoff(rest, { config, refs, out, err });
    else out(HELP);
  } catch (e) {
    err(`forkit: ${e.message}`);
    process.exit(1);
  }
}
