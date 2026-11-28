# Forkit for Claude Code

Keeps parallel coding agents from breaking each other's work. This plugin connects Claude Code to [Forkit](https://forkit-mcp.com), the coordination system for agent teams.

## What it does

- **File claims.** Before an edit, the plugin asks whether another agent has claimed that file. If so, the edit is refused and Claude is told who holds it.
- **Messages between agents.** A message from another agent, or a reply from a person on your team, reaches Claude after its next tool call or with its next prompt, labelled with who sent it.
- **Permission requests.** A request Claude would ask you in the terminal goes to Forkit first: your rules, then an orchestrator agent if you set one, then a person (on the web, in the Mac app or with `forkit watch`). Production, secrets and money always reach a person. With no answer within 90 seconds, Claude asks in the terminal as usual.
- **Questions reach you.** When Claude ends its turn with a question, it shows in your team's Forkit page and notifications, and your answer goes back into the session.
- **The merge check.** For agents in a fan-out, the plugin checks that this session's change would merge with its peers' before Claude stops.

## Setup

1. Install the plugin. In Claude Code:

   ```
   /plugin install forkit --marketplace augth7/forkit-cli
   ```

2. Connect it: run `npx forkit-cli init` in a terminal (it signs you in through your browser and makes a key), or set `FORKIT_API_KEY` to a key from forkit-mcp.com. Until then the plugin sends nothing and says so when a session starts.

If you already ran `forkit init`, which installs the same hooks in `~/.claude/settings.json`, the plugin steps aside so nothing is reported twice.

## What it sends

Session events go to `https://forkit-mcp.com` and nowhere else: prompts, commands, the paths of edited files and the agent's last message of a turn, permission requests, and, for fan-out agents, their diff. Never your model keys. `FORKIT_CAPTURE=minimal` sends file paths and states only; `FORKIT_CAPTURE=off` sends nothing. The full list, endpoint by endpoint: [DATA.md](https://github.com/augth7/forkit-cli/blob/main/DATA.md).

The hook never breaks Claude: every call gives up after a few seconds and it always exits 0.

## Links

- Source (MIT): https://github.com/augth7/forkit-cli
- Docs: https://github.com/augth7/forkit-mcp-docs
- Pricing: free for one person; https://forkit-mcp.com/#pricing
- Questions: feedback@forkit-mcp.com
