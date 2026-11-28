/**
 * forkit handoff --to codex|claude|<command> [--thread ID] [-m NOTE] [--dry-run]
 *
 * Hands a session from one agent to another in the same checkout (Claude Code to Codex, or any): a brief built from the
 * session's Forkit thread (what was asked, where it got to, recent commands and files, the person's latest messages, an
 * open question), the checkout's current change and a note, written to .forkit/handoff.md, and the receiving agent
 * started with it. The old thread records "Handed to …"; the new session links back to it (FORKIT_PARENT_THREAD).
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

/** The checkout's change is cut here; the rest is summarized with git diff --stat. */
export const HANDOFF_CHANGE_MAX = 60_000;
export const HANDOFF_PROMPT = 'Read .forkit/handoff.md in this checkout: another agent handed you its session. Continue the work it describes.';

const gitIn = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 });
  return r.status === 0 ? r.stdout : '';
};

/** What the receiving agent is called in the thread and the brief. */
export function receiverName(to) {
  if (to === 'codex') return 'Codex';
  if (to === 'claude' || to === 'claude-code') return 'Claude Code';
  return String(to).split(/\s+/)[0].split('/').pop() || 'another agent';
}

/**
 * How the receiving agent is started. Codex 0.160 has no --full-auto: `-s workspace-write` lets it edit this checkout.
 * Without a terminal the brief goes on stdin (`codex exec -`, `claude -p`); with one, the agent opens interactively and
 * is told to read the brief. Any other command runs through the shell with the brief on stdin and its path in
 * FORKIT_HANDOFF.
 */
export function receiverCommand(to, tty) {
  // Codex's workspace-write sandbox has no network by default; the receiving agent needs it to reach Forkit (claim,
  // share, check-merge). Owner's decision, 27 Nov 2026, after a real handoff's `forkit claim` failed with "fetch failed".
  const net = ['-c', 'sandbox_workspace_write.network_access=true'];
  if (to === 'codex') return tty ? { cmd: 'codex', args: ['-s', 'workspace-write', ...net, HANDOFF_PROMPT], stdin: false } : { cmd: 'codex', args: ['exec', '-s', 'workspace-write', ...net, '-'], stdin: true };
  if (to === 'claude' || to === 'claude-code') return tty ? { cmd: 'claude', args: [HANDOFF_PROMPT], stdin: false } : { cmd: 'claude', args: ['-p'], stdin: true };
  return { cmd: 'sh', args: ['-c', to], stdin: true };
}

/** The checkout's change since the commit its work started from (.git/forkit-base, else HEAD), capped. */
export function checkoutChange(cwd, max = HANDOFF_CHANGE_MAX) {
  const root = gitIn(cwd, ['rev-parse', '--show-toplevel']).trim();
  if (!root) return null;
  let base = '';
  const where = gitIn(root, ['rev-parse', '--git-path', 'forkit-base']).trim();
  if (where) { try { const kept = readFileSync(resolve(root, where), 'utf8').trim(); if (/^[0-9a-f]{40,64}$/.test(kept)) base = kept; } catch { /* none kept */ } }
  if (!base) base = gitIn(root, ['rev-parse', 'HEAD']).trim();
  const exclude = [':(exclude).forkit'];
  const diff = base ? gitIn(root, ['diff', base, '--', '.', ...exclude]) : '';
  const untracked = gitIn(root, ['ls-files', '--others', '--exclude-standard', '--', '.', ...exclude]).split('\n').filter(Boolean);
  const cut = diff.length > max;
  return {
    root, base, untracked,
    diff: cut ? diff.slice(0, max) : diff,
    more: cut ? diff.length - max : 0,
    stat: cut && base ? gitIn(root, ['diff', '--stat', base, '--', '.', ...exclude]) : '',
  };
}

const dataOf = (e) => (e?.data && typeof e.data === 'object' ? e.data : {});
const isNote = (e) => e.actor_kind === 'agent' && e.type === 'message' && typeof dataOf(e).kind === 'string';
// Another agent's message, recorded on this thread (appendPeerNote): never this agent's own words, nor a person's.
const isPeer = (e) => Boolean(dataOf(e).agent_message || dataOf(e).message_type);

/** The brief the receiving agent starts from. Pure: the thread and its events as GET /api/v1/threads/:id gives them. */
export function handoffBrief({ thread, events = [], to, note, change }) {
  const from = thread?.agent_name || 'another agent';
  const lines = [`# Handoff from ${from} to ${receiverName(to)}`, ''];
  lines.push(`${from} worked on this in this checkout and handed its session to you${thread?.id ? ` (Forkit thread ${thread.id}${thread.title ? `: ${thread.title}` : ''})` : ''}. Read this, look at the checkout, then carry on. What was asked came from the person; the rest is the previous agent's record of its work. Where they differ, newer instructions win: the note from whoever handed this over and the person's latest messages take precedence over what was first asked.`);
  const section = (title, body) => { if (body && String(body).trim()) lines.push('', `## ${title}`, '', String(body).trim()); };
  const own = events.filter(e => !isNote(e) && !isPeer(e));
  section('What was asked', thread?.intent);
  const prompts = own.filter(e => e.actor_kind === 'agent' && e.type === 'message' && dataOf(e).role === 'prompt').slice(-10);
  section('Later instructions', prompts.map(e => `- ${String(e.body).replace(/^Asked:\s*/, '')}`).join('\n'));
  const person = own.filter(e => e.actor_kind === 'user' && e.type === 'message').slice(-5);
  section('The person\'s latest messages', person.map(e => `- ${e.actor_name || 'A teammate'}: ${e.body}`).join('\n'));
  const where = [];
  if (thread?.state) where.push(`State: ${thread.state}`);
  if (thread?.checkpoint) where.push(`Last status: ${thread.checkpoint}`);
  const said = own.filter(e => e.actor_kind === 'agent' && e.type === 'message' && dataOf(e).role !== 'prompt' && e.body).at(-1);
  if (said) where.push(`Its last message:\n${String(said.body).slice(0, 4000)}`);
  section('Where it got to', where.join('\n'));
  if (thread?.state === 'waiting' && thread.note) section('Open question (still unanswered)', thread.note);
  const commands = own.filter(e => e.type === 'command').flatMap(e => (Array.isArray(dataOf(e).commands) ? dataOf(e).commands : [e.body])).filter(Boolean).slice(-15);
  section('Recent commands', commands.map(c => `- \`${String(c).split('\n')[0].slice(0, 300)}\``).join('\n'));
  const files = [...new Set(own.filter(e => e.type === 'artifact').flatMap(e => (Array.isArray(dataOf(e).paths) ? dataOf(e).paths : [])))].slice(-60);
  section('Files it changed', files.map(f => `- ${f}`).join('\n'));
  section('Note from whoever handed this over', note);
  if (change) {
    const parts = [];
    parts.push(change.base ? `Since commit ${change.base.slice(0, 12)}${change.untracked.length ? `, plus ${change.untracked.length} new ${change.untracked.length === 1 ? 'file' : 'files'}` : ''}.` : 'No commit yet.');
    if (change.untracked.length) parts.push(`New files: ${change.untracked.slice(0, 100).join(', ')}${change.untracked.length > 100 ? ` and ${change.untracked.length - 100} more` : ''}`);
    if (change.stat) parts.push(`Summary:\n\`\`\`\n${change.stat.trim()}\n\`\`\``);
    if (change.diff.trim()) parts.push(`\`\`\`diff\n${change.diff.trimEnd()}\n\`\`\``);
    else parts.push('No changes to tracked files.');
    if (change.more) parts.push(`… ${change.more} more characters of the diff not shown. See all of it with: git diff ${change.base.slice(0, 12)}`);
    section('The checkout\'s current change', parts.join('\n\n'));
  }
  lines.push('', '## When you finish', '', 'Your session reports to Forkit as usual; its thread links back to this one.');
  return `${lines.join('\n')}\n`;
}

async function call(cfg, key, path, body) {
  const res = await fetch(`${cfg.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'forkit-cli/0.4' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok) throw new Error(j?.error || `Forkit answered ${res.status}`);
  return j;
}

/**
 * Which thread is handed on: --thread, else FORKIT_THREAD, else the newest thread of this API key (or of this
 * machine's other agent keys) in this repository and branch.
 */
export async function findHandoffThread(cfg, argv, refs) {
  const i = argv.indexOf('--thread');
  const keys = [...new Set([cfg.key, ...Object.values(cfg.file?.keys ?? {})].filter(k => typeof k === 'string' && k))];
  if (i > -1 && argv[i + 1]) return { id: argv[i + 1], key: keys[0] };
  if (process.env.FORKIT_THREAD) return { id: process.env.FORKIT_THREAD, key: keys[0] };
  const q = new URLSearchParams({ mine: '1', limit: '1' });
  if (refs.repo) q.set('repo', refs.repo);
  if (refs.branch) q.set('branch', refs.branch);
  let best = null;
  for (const key of keys) {
    const r = await call(cfg, key, `/api/v1/threads?${q}`).catch(() => null);
    const t = r?.threads?.[0];
    if (t && (!best || String(t.last_event_at) > String(best.thread.last_event_at))) best = { thread: t, key };
  }
  return best ? { id: best.thread.id, key: best.key } : null;
}

export async function handoff(argv, { config, refs, out, err }) {
  const val = (n) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : undefined; };
  const to = val('--to');
  if (!to) throw new Error('Usage: forkit handoff --to codex|claude|<command> [--thread ID] [-m NOTE] [--dry-run]');
  const note = val('-m') ?? val('--message');
  const dry = argv.includes('--dry-run');
  const cfg = config(process.env.FORKIT_SOURCE);
  if (!cfg.key && !Object.keys(cfg.file?.keys ?? {}).length) throw new Error('No API key (run `forkit init` or set FORKIT_API_KEY).');
  const found = await findHandoffThread(cfg, argv, refs());
  if (!found) throw new Error('No Forkit thread for this checkout yet. Name one with --thread ID.');
  const meta = await call(cfg, found.key, `/api/v1/threads/${encodeURIComponent(found.id)}?after=999999999`);
  // The work, without the trace notes, reaching back until there is enough of it (found in review: 400 events of
  // thinking had pushed out every instruction and command).
  const last = Number(meta.last_seq) || 0;
  let after = Math.max(0, last - 400);
  let got = await call(cfg, found.key, `/api/v1/threads/${encodeURIComponent(found.id)}?after=${after}&notes=0`);
  for (let i = 0; i < 8 && after > 0 && (got.events?.length ?? 0) < 150; i++) {
    after = Math.max(0, after - 1000);
    got = await call(cfg, found.key, `/api/v1/threads/${encodeURIComponent(found.id)}?after=${after}&notes=0`);
  }
  const events = (got.events ?? []).slice(-400);
  const { events: _drop, ...thread } = got;
  const change = checkoutChange(process.cwd());
  const brief = handoffBrief({ thread, events, to, note, change });
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const how = receiverCommand(to, tty);
  if (dry) {
    out(brief);
    out(`Would start: ${[how.cmd, ...how.args.map(a => (/\s/.test(a) ? JSON.stringify(a) : a))].join(' ')}${how.stdin ? ' (brief on stdin)' : ''}`);
    return 0;
  }
  const root = change?.root ?? process.cwd();
  const path = join(root, '.forkit', 'handoff.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, brief);
  if (change?.root) {
    // .forkit/ never shows up in a diff, a patch or the merge check.
    const exclude = resolve(root, gitIn(root, ['rev-parse', '--git-path', 'info/exclude']).trim() || '.git/info/exclude');
    try { mkdirSync(dirname(exclude), { recursive: true }); if (!(existsSync(exclude) && readFileSync(exclude, 'utf8').split('\n').includes('.forkit/'))) appendFileSync(exclude, '\n.forkit/\n'); } catch { /* best effort */ }
  }
  const label = receiverName(to);
  await call(cfg, found.key, `/api/v1/threads/${encodeURIComponent(found.id)}/events`, {
    type: 'message', body: `Handed to ${label}${note ? `: ${note}` : ''}`, data: { kind: 'handoff_session', to: label, ...(note ? { note } : {}) },
  }).catch(e => err(`forkit: could not record the handoff on ${found.id} (${e.message})`));
  out(`Handing ${found.id} to ${label}. Brief: ${path}`);
  const env = { ...process.env, FORKIT_PARENT_THREAD: found.id, FORKIT_HANDOFF: path, FORKIT_TITLE: `${thread.title ?? 'Session'} (continued)`.slice(0, 200) };
  // The receiving session is a new one: it gets its own thread, linked back to this one.
  delete env.FORKIT_THREAD;
  delete env.FORKIT_SESSION;
  return new Promise((done) => {
    const child = spawn(how.cmd, how.args, { cwd: root, env, stdio: [how.stdin ? 'pipe' : 'inherit', 'inherit', 'inherit'] });
    child.on('error', (e) => { err(`forkit: could not start ${how.cmd} (${e.message})`); done(127); });
    child.on('close', (code) => done(code ?? 1));
    if (how.stdin) { child.stdin.on('error', () => {}); child.stdin.end(brief); }
  });
}
