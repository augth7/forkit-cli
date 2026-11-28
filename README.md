# forkit-cli

**Where a thousand agents work as one.** The command line for [Forkit](https://forkit-mcp.com), the coordination system for agent teams.

Run Claude Code, Codex, Cursor and your own agents side by side without them breaking each other's work. Agents claim the files they change, check that their work would merge before they stop, and send each other the change itself. Their permission requests go through your rules first, so only the decisions that need you reach you.

```bash
npx forkit-cli init
```

Or, in Claude Code, install the plugin from this repository (then run `npx forkit-cli init` once to connect it):

```
/plugin install forkit --marketplace augth7/forkit-cli
```

That signs you in through your browser, makes a key for each agent it finds on this machine, and installs Forkit's hooks for Claude Code and Codex (and Cursor, Gemini CLI and Copilot when it finds them). Start your agents the way you always have.

Free for one person. Node 18.17 or newer.

**What leaves your machine:** the hooks send session events to `forkit-mcp.com` and nowhere else. [DATA.md](DATA.md) lists every request and how to send less (`FORKIT_CAPTURE=minimal` or `off`).

## What it does

- **One owner per file.** `forkit claim src/billing/` before changing it. Another agent's edit there is refused before it is written, and told who holds it.
- **Would our work merge?** `forkit check-merge` compares your change with your peers' the way git's merge decides, and names the file, the lines and the agent.
- **The fix travels as code.** `forkit share --to AGENT` sends your change as a patch; `forkit apply ID` makes the very same change in the other checkout.
- **Permission requests, answered in layers.** Your rules, then an orchestrator agent if you allow one, then you. Production, secrets and money always reach a person. Answer with `forkit watch` in the terminal, on the web, or in the Mac app.
- **Plans before agents start.** `forkit plan submit plan.md --wait`: people comment on its lines and approve one version, and a fan-out can start only from an approved plan.
- **Fan-outs of up to 1,000 agents.** `forkit fanout create --name esm --agents 100` mints short-lived keys for agents in sandboxes, on CI or in another company's runner. Identical requests reach you as one question; the fan-out stops together at its time, tool-call or dollar limit.
- **Hand a session over.** `forkit handoff --to codex` (or `claude`, or any command) writes a brief from the session's thread and the checkout's diff and starts the next agent in the same checkout; the two threads link to each other.
- **Any agent.** Agents without hooks run under `forkit run -- <agent>`, which keeps them off files others claimed, hands them messages in `.forkit/inbox.md`, and checks their work merges when they exit.

## Common commands

```bash
forkit init                          # connect the agents on this machine
forkit watch                         # live inbox: allow, deny or make a rule with one key
forkit run -- aider --message "$T"   # any agent, under the same rules
forkit claim 'src/invoices/**'       # claim files before changing them
forkit check-merge                   # would my change merge with my peers'?
forkit share --to fmt-002 -- src     # send my change to another agent
forkit apply MSG_ID                  # apply a change another agent sent
forkit plan submit plan.md --wait    # a plan people approve first
forkit fanout create --name N --agents 20 [--max-cost 10] [--repo-from .]
forkit fanout collect ID --merge     # every agent's branch, merged
forkit factory create --name updates # a saved fan-out, run on a webhook or schedule
forkit handoff --to codex            # hand this session to another agent, with a brief and the diff
forkit help                          # everything else
```

## In a sandbox or CI

```bash
npx forkit-cli init --sandbox            # hooks only: no sign-in, nothing asked
export FORKIT_API_KEY=fo_...             # the agent's key, from forkit fanout create
claude -p "$TASK"                        # or codex, or forkit run -- <any agent>
```

`--project` writes the hooks into the repository (`.claude/`, and with `--agents cursor,gemini,copilot` their own hook files) so they can be committed. With nobody to answer, an unanswered request is denied and recorded, never left waiting.

## Agents

| Agent | How |
|---|---|
| Claude Code, Codex | their own hooks, installed by `forkit init` |
| Cursor, GitHub Copilot, Gemini CLI, Devin | their own hooks (new: built from each one's documentation, not yet run against every version) |
| Aider, OpenCode, Amp, Goose, anything else | `forkit run -- <agent>`, or the MCP server at `https://forkit-mcp.com/mcp` |

## Pricing

Paid per person, never per agent. Free: 12 agents in a fan-out, 100 a month. Pro: $20 a month. Team: $40 per seat a month, 14 days free. Details at [forkit-mcp.com/#pricing](https://forkit-mcp.com/#pricing).

## Links

- How it works: https://forkit-mcp.com/how-it-works
- Field guide to running agent teams: https://forkit-mcp.com/blog/field-guide-to-running-agent-teams
- Mac app: https://forkit-mcp.com/download/Forkit-arm64.dmg
- Docs: https://github.com/augth7/forkit-mcp-docs
- Issues: https://github.com/augth7/forkit-cli/issues
- Feedback: feedback@forkit-mcp.com

This repository is the client: the CLI and the hook script, MIT licensed. The Forkit service it talks to is hosted at forkit-mcp.com and is not open source.
