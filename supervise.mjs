/**
 * forkit run -- <agent>: Forkit for any agent, with no hooks of its own (26 Nov 2026).
 *
 * The hooks Claude Code and Codex run are what refuse an edit, hand over a message and hold an agent whose work would
 * not merge. An agent without hooks gets the same from the one place every agent shares, its checkout:
 *   - every few seconds the files it changed are reported, and a fan-out agent's diff goes to its fan-out's page;
 *   - files another agent has claimed are made read-only here, and if one is changed anyway (an editor that saves by
 *     replacing the file) the change is set aside in .git/forkit/blocked/ and the file put back, and the agent is told;
 *   - messages from people and other agents are written to .forkit/inbox.md (and `forkit messages` prints them);
 *   - a stopped fan-out ends the agent;
 *   - when it exits, a fan-out agent's change is checked against its peers' (waiting for them like the Stop hook), and
 *     --on-conflict CMD is run with the reason in FORKIT_REASON so the agent can fix it; an unresolved conflict exits 3.
 */
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, chmodSync, renameSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { mergeCheck, mergeReason, startingCommit, formatAgentMessages, personReplies, formatReplies } from './forkit-hook.mjs';

const err = (s) => process.stderr.write(`${s}\n`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));

function gitIn(cwd, args, timeout = 10_000) {
  try { return execFileSync('git', args, { cwd, timeout, maxBuffer: 50 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return ''; }
}
const lines = (t) => (t ? t.split('\n').filter(Boolean) : []);

/** Forkit's glob, the same as the server's (src/db/rules.ts): `**`, `*`, `?`, a trailing `/` for a folder, no slash = any folder. */
export function globMatch(pattern, path) {
  let p = String(pattern).trim().replace(/^\.?\//, '');
  if (p.endsWith('/')) p += '**';
  const anywhere = !p.includes('/');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') { if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; } } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(anywhere ? `^(?:.*/)?${re}(?:/.*)?$` : `^${re}(?:/.*)?$`).test(String(path).replace(/^\.?\//, ''));
}

/**
 * Other agents' exclusive claims that apply here. The server says which are this session's (`mine`); an older server
 * does not, and then a claim on this session's thread is ours.
 */
export function othersClaims(leases, { thread, repo }) {
  return (leases ?? []).filter(l => l && l.mode === 'exclusive'
    && (typeof l.mine === 'boolean' ? !l.mine : !(thread && l.thread_id === thread))
    && (!l.repo || !repo || l.repo === repo));
}

/** The claim covering a path, if any. */
export const claimFor = (claims, path) => claims.find(l => globMatch(l.pattern, path)) ?? null;

/** What the agent is told when its edit under someone's claim was set aside. */
export function blockedNote(lease, path, kept) {
  return `${lease.agent_name || 'Another agent'} has claimed ${lease.pattern} in Forkit${lease.reason ? ` (${lease.reason})` : ''} until ${lease.expires_at || 'later'}, `
    + `so your change to ${path} was undone${kept ? ` (your version is kept in ${kept})` : ''}. Work on something else, or ask ${lease.agent_name || 'that agent'}: forkit message --to ${lease.agent_name || 'AGENT'} -m "…".`;
}

export function parseRunArgs(argv) {
  const sep = argv.indexOf('--');
  const opts = sep === -1 ? [] : argv.slice(0, sep);
  const cmd = sep === -1 ? argv : argv.slice(sep + 1);
  const val = (name) => { const i = opts.indexOf(name); return i === -1 ? undefined : opts[i + 1]; };
  return { cmd, title: val('--title'), onConflict: val('--on-conflict'), watch: !opts.includes('--no-watch') };
}

export async function supervise(argv, { config, sourceFor, refs }) {
  const { cmd, title, onConflict, watch } = parseRunArgs(argv);
  if (cmd.length === 0) {
    err('usage: forkit run [--title T] [--on-conflict CMD] [--no-watch] -- <command> [args...]');
    process.exit(2);
  }
  const source = sourceFor(cmd[0]);
  const cfg = config(source);
  if (!cfg.key) err('forkit: no API key (run `forkit init` or set FORKIT_API_KEY); running without reporting.');
  const on = Boolean(cfg.key) && cfg.mode !== 'off';
  const session = randomUUID();
  const cwd = process.cwd();
  const root = gitIn(cwd, ['rev-parse', '--show-toplevel']).trim();
  const fanoutAgent = (/^fo_/.test(cfg.key ?? '') || process.env.FORKIT_MERGE_CHECK === '1') && process.env.FORKIT_MERGE_CHECK !== '0';
  const start = refs();
  // The commit this work started from: a fan-out agent's is kept in .git/forkit-base, so committing hides nothing.
  const base = root ? (fanoutAgent ? startingCommit(root) : start.head_sha) || start.head_sha : undefined;
  const gitDir = root ? (gitIn(root, ['rev-parse', '--absolute-git-dir']).trim() || join(root, '.git')) : '';
  const inboxPath = root ? join(root, '.forkit', 'inbox.md') : join(cwd, '.forkit-inbox.md');
  if (root) {
    // .forkit/ never shows up in a diff, a patch or the merge check.
    const exclude = join(gitDir, 'info', 'exclude');
    try { mkdirSync(dirname(exclude), { recursive: true }); if (!(existsSync(exclude) && readFileSync(exclude, 'utf8').split('\n').includes('.forkit/'))) appendFileSync(exclude, '\n.forkit/\n'); } catch {}
  }

  const st = { thread: null, mseq: 0, seen: 0, personSeq: 0, inbox: null, leases: true, stopped: null };
  const headers = { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-run/0.4', 'X-Forkit-Session': session };
  const call = async (path, body, timeoutMs = 8000) => {
    if (!on) return null;
    try {
      const res = await fetch(`${cfg.url}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 403) {
        const j = await res.json().catch(() => null);
        if (j?.stop) st.stopped = typeof j.reason === 'string' && j.reason ? j.reason : 'This Forkit fan-out was stopped.';
        return null;
      }
      return res.ok ? await res.json().catch(() => ({})) : null;
    } catch { return null; }
  };
  const capture = async (ev) => {
    const r = await call('/api/v1/capture', { source, session_id: session, receives: true, mseq: st.mseq, ...refs(), ...ev }, ev.event === 'start' ? 15_000 : 8000);
    if (r?.thread_id) st.thread = r.thread_id;
    if (Number.isInteger(r?.inbox)) st.inbox = r.inbox;
    if (typeof r?.leases === 'boolean') st.leases = r.leases;
    if (Number.isInteger(r?.person_seq)) st.personSeq = Math.max(st.personSeq, r.person_seq);
    if (Number.isInteger(r?.last_seq) && !st.seen) st.seen = r.last_seq;
    return r;
  };

  // ── what the agent is told ──────────────────────────────────────────────
  const tell = (text) => {
    try { mkdirSync(dirname(inboxPath), { recursive: true }); appendFileSync(inboxPath, `\n## ${new Date().toISOString()}\n\n${text}\n`); } catch {}
    // Into an agent's own screen only when nobody is looking at one: a line in a full-screen terminal app garbles it.
    if (!process.stderr.isTTY || process.env.FORKIT_INBOX_STDERR === '1') err(`forkit: ${text}`);
    else err(`forkit: new in ${inboxPath}`);
  };

  const started = await capture({ event: 'start', ...start, title: title ?? `${cmd[0]}${start.repo ? ` in ${start.repo}` : ''}` });
  if (started) err(`forkit: reporting to ${cfg.url}/threads/${started.thread_id}${root && watch ? ' (watching this checkout)' : ''}`);
  if (st.stopped) { err(`forkit: ${st.stopped}`); process.exit(1); }

  // ── the checkout ─────────────────────────────────────────────────────────
  const untrackedBefore = new Set(root ? lines(gitIn(root, ['ls-files', '--others', '--exclude-standard'])) : []);
  const dirty = () => {
    if (!root) return [];
    const tracked = lines(gitIn(root, ['diff', '--name-only', base || 'HEAD']));
    const fresh = lines(gitIn(root, ['ls-files', '--others', '--exclude-standard'])).filter(f => !untrackedBefore.has(f));
    return [...new Set([...tracked, ...fresh])].filter(f => !f.startsWith('.forkit/')).slice(0, 2000);
  };
  const stamp = (rel) => { try { const s = statSync(join(root, rel)); return `${s.mtimeMs}:${s.size}`; } catch { return 'gone'; } };
  const stamps = new Map();
  /** path → { mode, content, lease }: files another agent holds, made read-only here. */
  const guarded = new Map();
  let claims = [];
  let claimsAt = 0;
  let allFiles = [];
  let allFilesAt = 0;
  let diffAt = 0;
  let diffDirty = false;
  let diffBusy = false;

  const guard = (rel, lease) => {
    const abs = join(root, rel);
    let s;
    try { s = statSync(abs); } catch { guarded.set(rel, { mode: null, content: null, lease }); return; }
    if (!s.isFile()) return;
    const content = s.size <= 2 * 1024 * 1024 ? readFileSync(abs) : null;
    try { chmodSync(abs, s.mode & ~0o222); } catch {}
    guarded.set(rel, { mode: s.mode & 0o7777, content, lease });
    stamps.set(rel, stamp(rel));
  };
  const unguard = (rel) => {
    const g = guarded.get(rel);
    guarded.delete(rel);
    if (g?.mode != null) { try { chmodSync(join(root, rel), g.mode); } catch {} }
  };
  const setAside = (rel) => {
    const dir = join(gitDir, 'forkit', 'blocked');
    const kept = join(dir, `${Date.now()}-${rel.replace(/[/\\]/g, '__')}`);
    try { mkdirSync(dir, { recursive: true }); renameSync(join(root, rel), kept); return kept; } catch { return null; }
  };
  /** A file under someone's claim changed anyway: their version back, ours aside. */
  const undo = (rel, lease) => {
    const abs = join(root, rel);
    const g = guarded.get(rel);
    if (g && g.mode !== null && !g.content) {
      // Too large to keep a copy of: the agent is told, and the file is left as it is.
      stamps.set(rel, stamp(rel));
      return tell(blockedNote(lease, rel, null).replace('was undone', 'conflicts with that claim and could not be undone (the file is too large); put it back yourself'));
    }
    const kept = existsSync(abs) ? setAside(rel) : null;
    if (g?.content) {
      try { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, g.content); chmodSync(abs, g.mode & ~0o222); } catch {}
    }
    stamps.set(rel, stamp(rel));
    tell(blockedNote(lease, rel, kept && root ? kept.replace(`${root}/`, '') : kept));
  };

  const refreshClaims = async () => {
    if (!root || !st.thread) return;
    const r = await call(`/api/v1/leases?thread=${encodeURIComponent(st.thread)}`);
    if (!r) return;
    claimsAt = Date.now();
    claims = othersClaims(r.leases, { thread: st.thread, repo: start.repo });
    if (claims.length && (!allFiles.length || Date.now() - allFilesAt > 60_000)) {
      allFiles = [...lines(gitIn(root, ['ls-files'])), ...lines(gitIn(root, ['ls-files', '--others', '--exclude-standard']))].slice(0, 50_000);
      allFilesAt = Date.now();
    }
    const want = new Map();
    for (const f of claims.length ? allFiles : []) { const l = claimFor(claims, f); if (l) want.set(f, l); }
    for (const rel of [...guarded.keys()]) if (!want.has(rel)) unguard(rel);
    for (const [rel, l] of want) { if (!guarded.has(rel)) guard(rel, l); else guarded.get(rel).lease = l; }
  };

  /**
   * Messages and a person's replies. Without hooks nothing tells this process that something arrived while the agent
   * changes no files, so it asks every FORKIT_RUN_POLL seconds (default 10): the messages read is also how a stopped
   * fan-out is noticed. A person's replies are looked for every other time, or at once when a report said there is one.
   */
  let polls = 0;
  const readInbox = async () => {
    if (!st.thread) return;
    const parts = [];
    polls += 1;
    if (st.personSeq > st.seen || polls % 2 === 1) {
      const t = await call(`/api/v1/threads/${encodeURIComponent(st.thread)}?after=${st.seen}`);
      if (t) {
        st.seen = Math.max(st.seen, ...(t.events ?? []).map(e => e.seq));
        const replies = personReplies(t.events);
        if (replies.length) parts.push(`A teammate wrote to you in Forkit while you work. ${formatReplies(replies)}\nTake it into account now: it may change what you should do next.`);
      }
    }
    const r = await call(`/api/v1/messages?thread=${encodeURIComponent(st.thread)}&after=${st.mseq}&hook=1`);
    const { text, last } = formatAgentMessages(r?.messages, 20_000);
    if (last) { st.mseq = last; parts.push(text); }
    st.inbox = 0;
    if (parts.length) tell(parts.join('\n\n'));
  };

  let lastInboxAt = 0;
  const tick = async () => {
    if (!root || !watch) return;
    const now = Date.now();
    // Claims: often while someone holds one, else every 30 s (a claim may have been made since).
    if (st.leases || now - claimsAt > 30_000) { if (now - claimsAt > 5_000) await refreshClaims(); }
    const changed = [];
    const paths = new Set([...dirty(), ...guarded.keys()]);
    for (const rel of paths) {
      const s = stamp(rel);
      if (stamps.get(rel) === s) continue;
      const before = stamps.get(rel);
      stamps.set(rel, s);
      const lease = guarded.get(rel)?.lease ?? claimFor(claims, rel);
      if (lease && !(before === undefined && s === 'gone')) { undo(rel, lease); continue; }
      changed.push(rel);
    }
    if (changed.length) {
      diffDirty = true;
      await capture({ event: 'files', paths: changed.slice(0, 500) });
    }
    // A fan-out agent's change so far, for the person watching its fan-out's page.
    const every = num(process.env.FORKIT_LIVE_DIFF, 30) * 1000;
    if (fanoutAgent && diffDirty && every > 0 && now - diffAt >= every && !diffBusy) {
      diffAt = now; diffDirty = false; diffBusy = true;
      mergeCheck(cfg, root, [], { maxNew: 200 }).catch(() => null).finally(() => { diffBusy = false; });
    }
    if (st.personSeq > st.seen || st.inbox > 0 || now - lastInboxAt >= num(process.env.FORKIT_RUN_POLL, 10) * 1000) { lastInboxAt = now; await readInbox(); }
  };

  // ── the agent ────────────────────────────────────────────────────────────
  const ignore = () => {};
  process.on('SIGINT', ignore);
  process.on('SIGTERM', ignore);
  const childEnv = { ...process.env, FORKIT_SESSION: session, FORKIT_SOURCE: source, ...(st.thread ? { FORKIT_THREAD: st.thread } : {}), FORKIT_INBOX: inboxPath };
  let child = null;
  const runOne = (argvOrShell, shell, extraEnv = {}) => new Promise(resolve => {
    child = shell
      ? spawn(argvOrShell, { shell: true, stdio: 'inherit', env: { ...childEnv, ...extraEnv } })
      : spawn(argvOrShell[0], argvOrShell.slice(1), { stdio: 'inherit', env: { ...childEnv, ...extraEnv } });
    child.on('error', e => { err(`forkit: ${e.message}`); resolve(127); });
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  });
  let ticking = false;
  const timer = setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try { await tick(); } catch {} finally { ticking = false; }
    if (st.stopped && child && child.exitCode === null) {
      err(`forkit: ${st.stopped}`);
      tell(st.stopped);
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10_000).unref();
    }
  }, Math.max(250, num(process.env.FORKIT_WATCH_MS, 2000)));

  let code = await runOne(cmd, false);

  // ── when it is done: would this work merge with its peers'? ─────────────
  let conflict = null;
  if (fanoutAgent && root && on && !st.stopped) {
    const holds = Math.max(0, Math.min(num(process.env.FORKIT_MERGE_HOLDS, 3), num(process.env.FORKIT_MERGE_MAX_HOLDS, 10)));
    for (let held = 0; ; held++) {
      while (ticking) await sleep(50);
      await tick().catch(() => {});
      const until = Date.now() + Math.min(num(process.env.FORKIT_MERGE_WAIT, 300), num(process.env.FORKIT_MERGE_MAX, 840)) * 1000;
      const poll = Math.max(0.2, num(process.env.FORKIT_MERGE_POLL, 15)) * 1000;
      let r = await mergeCheck(cfg, root).catch(() => null);
      if (r?.clean && r.waiting_for?.length) err(`forkit: waiting for ${r.waiting_for.join(', ')} to check in before finishing`);
      while (r && r.clean && r.waiting_for?.length && Date.now() + poll <= until && !st.stopped) {
        await sleep(poll);
        r = await mergeCheck(cfg, root).catch(() => r);
      }
      conflict = r && !r.clean && r.conflicts?.length ? r : null;
      if (!conflict) break;
      const reason = mergeReason(conflict);
      tell(reason);
      if (!onConflict || held >= holds || st.stopped) break;
      err('forkit: running --on-conflict with the reason in FORKIT_REASON');
      code = await runOne(onConflict, true, { FORKIT_REASON: reason });
    }
  }

  clearInterval(timer);
  while (ticking) await sleep(50);
  if (!st.stopped) await tick().catch(() => {});
  for (const rel of [...guarded.keys()]) unguard(rel);
  const files = dirty();
  if (files.length && !watch) await capture({ event: 'files', paths: files.slice(0, 500) });
  if (cfg.mode === 'full') await capture({ event: 'command', command: cmd.join(' '), exit_code: code });
  await capture({ event: 'end' });
  if (conflict) {
    err(`forkit: ${mergeReason(conflict)}`);
    process.exit(code || 3);
  }
  process.exit(st.stopped ? (code || 1) : code);
}

/** forkit claim PATTERN… [--ttl S] [--shared] [--reason TEXT]: claim files for this session (any agent). Exit 1 if any refused. */
export async function claimCmd(argv, cfg) {
  const val = (n) => { const i = argv.indexOf(n); return i === -1 ? undefined : argv[i + 1]; };
  const skip = new Set(['--ttl', '--reason'].flatMap(n => { const i = argv.indexOf(n); return i === -1 ? [] : [i, i + 1]; }));
  const patterns = argv.filter((a, i) => !skip.has(i) && !a.startsWith('--'));
  if (!patterns.length) throw new Error('Usage: forkit claim PATTERN… [--ttl SECONDS] [--shared] [--reason TEXT]');
  const r = await agentCall(cfg, '/api/v1/leases', {
    patterns, mode: argv.includes('--shared') ? 'shared' : 'exclusive', ...(val('--ttl') ? { ttl_seconds: Number(val('--ttl')) } : {}),
    ...(val('--reason') ? { reason: val('--reason') } : {}), ...(process.env.FORKIT_THREAD ? { thread_id: process.env.FORKIT_THREAD } : {}),
  });
  const granted = (r.leases ?? []).map(l => l.pattern);
  if (granted.length) process.stdout.write(`Claimed ${granted.join(', ')} until ${r.leases[0].expires_at}.\n`);
  for (const x of r.refused ?? []) process.stdout.write(`Not granted: ${x.pattern} (${x.holder} holds ${x.held_pattern} until ${x.expires_at}). Ask them: forkit message --to ${x.holder} -m "…"\n`);
  if ((r.refused ?? []).length) process.exitCode = 1;
}

/** forkit release: this session's claims (FORKIT_THREAD), or every claim this key made without a session. */
export async function releaseCmd(_argv, cfg) {
  let body;
  if (process.env.FORKIT_THREAD) body = { thread_id: process.env.FORKIT_THREAD };
  else {
    // No session: this key's own live claims, released by id (the server marks them `mine`).
    const { leases } = await agentCall(cfg, '/api/v1/leases');
    const ids = (leases ?? []).filter(l => l.mine).map(l => l.id).slice(0, 200);
    if (!ids.length) return void process.stdout.write('Released 0 claim(s).\n');
    body = { ids };
  }
  const r = await agentCall(cfg, '/api/v1/leases/release', body);
  process.stdout.write(`Released ${r.released ?? 0} claim(s).\n`);
}

/** forkit message --to AGENT -m TEXT [--question] [--reply-to ID]: a message to another agent, without a patch. */
export async function messageCmd(argv, cfg) {
  const val = (n) => { const i = argv.indexOf(n); return i === -1 ? undefined : argv[i + 1]; };
  const to = val('--to');
  const body = val('-m') ?? val('--message');
  if (!to || !body) throw new Error('Usage: forkit message --to AGENT -m TEXT [--question] [--reply-to MESSAGE_ID]');
  const replyTo = val('--reply-to');
  const type = replyTo ? 'answer' : argv.includes('--question') ? 'question' : 'handoff';
  const r = await agentCall(cfg, '/api/v1/messages', { type, to, body, ...(replyTo ? { in_reply_to: replyTo } : {}), ...(process.env.FORKIT_THREAD ? { from_thread: process.env.FORKIT_THREAD } : {}) });
  process.stdout.write(`Sent ${r.id ?? '(queued)'} to ${to}.\n`);
}

/**
 * forkit messages [--wait S]: what other agents sent this session (FORKIT_THREAD) or, without one, this key, since the
 * last time this command looked. Its place is kept in ~/.config/forkit/sessions/, so each message is printed once.
 */
export async function messagesCmd(argv, cfg) {
  const i = argv.indexOf('--wait');
  const wait = i === -1 ? 0 : Math.min(120, Math.max(1, Number(argv[i + 1]) || 60));
  const where = process.env.FORKIT_THREAD ? `thread=${encodeURIComponent(process.env.FORKIT_THREAD)}&` : '';
  const dir = join(homedir(), '.config', 'forkit', 'sessions');
  const file = join(dir, `messages-${createHash('sha256').update(`${cfg.key}|${process.env.FORKIT_THREAD ?? ''}`).digest('hex').slice(0, 24)}.json`);
  let after = 0;
  try { after = Number(JSON.parse(readFileSync(file, 'utf8')).after) || 0; } catch {}
  const all = [];
  for (let page = 0; page < 20; page++) {
    const r = await agentCall(cfg, `/api/v1/messages?${where}after=${after}&limit=50`);
    const got = r.messages ?? [];
    all.push(...got);
    if (got.length) after = Math.max(after, ...got.map(m => m.seq));
    if (got.length < 50) break;
  }
  if (!all.length && wait) {
    const r = await agentCall(cfg, `/api/v1/messages/wait?${where}after=${after}&timeout=${wait}`, undefined, (wait + 15) * 1000);
    all.push(...(r.messages ?? []));
    if (all.length) after = Math.max(after, ...all.map(m => m.seq));
  }
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(file, JSON.stringify({ after }), { mode: 0o600 }); } catch {}
  const { text } = formatAgentMessages(all, 200_000);
  process.stdout.write(text ? `${text}\n` : 'No new messages.\n');
}

async function agentCall(cfg, path, body, timeoutMs = 20_000) {
  if (!cfg.key) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const res = await fetch(`${cfg.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${cfg.key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.4' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(j?.error || j?.reason || `Forkit answered ${res.status}`);
  return j ?? {};
}

export const AGENTS_MD_START = '<!-- forkit:start -->';
export const AGENTS_MD_END = '<!-- forkit:end -->';

/** The block `forkit init --project` keeps in AGENTS.md: how any agent coordinates through Forkit with the CLI alone. */
export function agentsMdBlock() {
  return `${AGENTS_MD_START}
## Working alongside other agents (Forkit)

Other agents may be changing this repository at the same time, each in its own copy. Forkit keeps you out of each other's way. If \`forkit\` is not installed, use \`npx -y forkit-cli\` in its place.

- **Before you change files, claim them:** \`forkit claim src/billing/ --reason "invoice totals"\`. If a claim is not granted, another agent owns those files: work on something else or ask them.
- **Read your messages** from people and other agents in \`.forkit/inbox.md\`, or with \`forkit messages\`. A person's message may change what you should do.
- **Talk to another agent:** \`forkit message --to AGENT -m "…"\` (add \`--question\` when you need an answer).
- **Send your change instead of describing it:** \`forkit share --to AGENT -- PATHS\`; apply one sent to you with \`forkit apply ID\` (\`--replace\` if theirs already includes yours).
- **Before you finish, check your work merges with your peers':** \`forkit check-merge\`. If it reports a conflict, agree with that agent who keeps which lines, then check again.
- **Ask before risky commands:** \`forkit ask -- <command>\` (exit 0 allowed, 1 denied, 2 no answer: treat 2 as no).
- When you are done, release your claims: \`forkit release\`.
${AGENTS_MD_END}`;
}

/** AGENTS.md with Forkit's block added, or replaced where it already is. */
export function withAgentsMd(text) {
  const block = agentsMdBlock();
  const s = text ?? '';
  const a = s.indexOf(AGENTS_MD_START);
  const b = s.indexOf(AGENTS_MD_END);
  if (a !== -1 && b > a) return `${s.slice(0, a)}${block}${s.slice(b + AGENTS_MD_END.length)}`;
  return s.trim() ? `${s.replace(/\s+$/, '')}\n\n${block}\n` : `# Agents\n\n${block}\n`;
}

