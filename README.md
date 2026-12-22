# ai-box

One container that runs coding agents, Claude and Codex side by side, with a private website
for what they make.

Drive it with `./box`, a thin wrapper around `docker compose` that takes the same arguments. It
names the box after this machine, `<host>-box`, which is what the apps show, so boxes on
different machines don't collide. The prefix is `hostname -s`; set `BOX_HOST` in `.env` to
override it. Plain `docker compose` still works, but names the box `local-box`. An existing
container picks up a new name only when recreated (`./box up -d --force-recreate`).

On Windows, start with [Windows](#windows-wsl2--docker-desktop). If you ran the separate
`claude` and `codex` boxes, see [Moving from the separate boxes](#moving-from-the-separate-boxes).

## Running the box

| | |
|---|---|
| Build | `./box build` |
| Log in to Claude (once per host) | `./box run --rm box claude auth login` |
| Log in to Codex (once per host) | `./box run --rm box codex login --device-auth` |
| Set the website password (once per host) | `./box run --rm box web set-password` |
| Run | `./box up -d` |
| Logs (Claude) | `./box logs -f box` |
| Logs (everything else) | `./box exec box tail -f ~/logs/codex.log` |
| Codex pairing code | `./box exec box codex remote-control pair` |
| Restart | `./box restart box` |
| Rebuild + run | `./box up -d --build` |
| Shell | `./box run --rm box bash` |

The logins and the password are the only interactive steps. They persist in `./ai-box`, which
is bind-mounted as `$HOME`, so they survive restarts and rebuilds.

The box runs Claude's remote control and Codex's app-server daemon. If one exits, only that one
is restarted; the other's sessions carry on. Each agent waits for its own login, so you can log
in to either first, before or after starting the box; until then the logs repeat the command.

Once up, Claude appears as `<host>-box` in the Code tab at claude.ai/code and in the Claude
mobile app. Codex's login opens no browser: it prints a URL and a code to enter on any device.

Sessions run with permissions, approvals and Codex's own sandbox disabled and no prompts: the
container is the sandbox.

## Website

The box serves `~/www` (inside the box) on port 8080 for as long as it runs. The site is
private: every page needs the owner's password, or a share link the owner made for that page.
Until a password is set, the site is locked.

### Putting it on the internet

Set `TUNNEL_TOKEN` in `.env` and the box also runs `cloudflared`, publishing the site through a
Cloudflare tunnel:

1. In Cloudflare Zero Trust, create a tunnel (Networks → Tunnels) and copy its token.
2. Add a public hostname to it with the service `http://localhost:8080`.
3. Put `TUNNEL_TOKEN=<token>` and `WWW_DOMAIN=<that hostname>` in `.env` and recreate the box:
   `./box up -d --force-recreate`.

One token is one tunnel, so run only one box with it: with several, Cloudflare spreads
requests across them at random.

### Password

`./box run --rm box web set-password` asks for a password (at least 8 characters) twice. With
the box running, `./box exec box web set-password` does the same. It works at once, without a
restart, and logs out every browser. There is one owner, so no username. A browser stays logged
in for 90 days after its last visit. Repeated wrong passwords are slowed down, for each
address and overall.

### Reports and share links

Reports live at `/report/`, where the homepage lists them with the rest of `~/www`. `/` goes
there too, unless you put your own `~/www/index.html`. Each item is private or public. Public
means that anyone with its link, `https://<domain>/s/<token>/`, can open that item and nothing
else. Switch it on the homepage, ask an agent to, or use the command (`./box exec box web …`):

| | |
|---|---|
| `web share <path>` | Make it public and print its link (the current one if it is already public) |
| `web unshare <path>` | Make it private; the link stops working at once |
| `web list` | List everything shared, with links |

`<path>` is relative to `~/www`, for example `report/2026-12-23-topic`, and can be any file or
folder. A link works until you end it. Sharing the same thing again makes a new link, and the
old one stays dead. Updating a report keeps its link; deleting it ends the link.

The password hash, sessions and shares are in `~/.box-web/`, outside the served folder. The
addresses `/s/` and `/_box/` belong to the website itself, so folders named `s` or `_box` in
`~/www` can't be opened there.

### Changing the domain

Change `WWW_DOMAIN` in `.env` (and the hostname in Cloudflare) and recreate the box. You log in
once on the new domain. Every share keeps its `/s/<token>/` path there, but links you already
sent contain the old domain, and work only while that domain still points at the box.

### What the login does not cover

- **Other ports.** The login covers only this web server. A dev server that you give its own
  Cloudflare hostname bypasses it and needs its own protection, such as Cloudflare Access.
- **Scripts in pages.** A page you open while logged in runs as you, so a script in it could
  change what is shared. That is accepted because only your own agents publish here. Do not
  host pages you don't trust.

### Logs

Services other than Claude log to `~/logs/<name>.log` inside the box: `web` (login and
sharing), `files` (the file server behind it), `tunnel`, `codex`, `cron`. For example
`./box exec box tail -f ~/logs/tunnel.log`. Claude's screen owns `./box logs`.

### Tests

`node --test web/test/web.test.mjs` checks access rules, share links, path handling and report
publishing. It runs without Docker, on Linux with Node 22, Caddy and jq, for example inside the
box.

## Signed commits

The box can sign the commits and tags it makes, so GitHub shows them as **Verified**. It
signs with an SSH key of its own, not yours: the agents run with every permission
bypassed, and a forwarded host key would let them log in wherever that key does. A key
added to GitHub as a *Signing Key* can sign commits but not authenticate.

1. In `.env`, set `GIT_SIGNING=1` and the git identity (`GIT_AUTHOR_NAME`,
   `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL`). The committer email
   must be a verified address on your GitHub account, or GitHub won't verify the commits.
2. Recreate the box: `./box up -d --force-recreate`. On first start it creates
   `~/.ssh/git-signing` in its home and prints the public key to `./box logs box`.
3. Add that key at https://github.com/settings/ssh/new with the key type **Signing Key**.
   `./box exec box cat ~/.ssh/git-signing.pub` prints it again (on the host it is
   `./ai-box/.ssh/git-signing.pub`, root-only on Linux and WSL), or use
   `gh ssh-key add <file> --type signing` (needs the
   `admin:ssh_signing_key` scope: `gh auth refresh -s admin:ssh_signing_key`).

Each machine's box has its own key, so register one per box you run. Until a key is
registered, GitHub shows that box's commits as **Unverified**. To revoke a key, delete it on
GitHub and remove `./ai-box/.ssh/git-signing*`; the box makes a new one on its next start.
Unset `GIT_SIGNING` and recreate the box to stop signing.

## Instructions and skills

Everything in `context/` is mounted read-only into the box and wired up to both agents:

- `context/AGENTS.md` — standing instructions. Claude reads it as its managed
  `/etc/claude-code/CLAUDE.md`, Codex as `$CODEX_HOME/AGENTS.md`.
- `context/skills/<name>/SKILL.md` — skills, linked into `$CLAUDE_CONFIG_DIR/skills` and
  `$CODEX_HOME/skills`. Each `SKILL.md` starts with frontmatter:

  ```markdown
  ---
  name: my-skill
  description: What it does and when to use it.
  ---
  ```

Skills so far:

- `create-report`: turns a finished investigation into an interactive HTML report in one of
  seven templates (longread, paper, notebook, cockpit, roadmap, blueprint, atlas) and
  publishes it to `~/www/report/`, private unless you say it is public (see "Website"). The
  agent picks a template and says which; reply with another template's name to switch.
  `/report/report-formats/` shows every template rendering the same example report.
- `agent-orchestrator`: launches Claude or Codex as background runs and schedules recurring
  or one-shot runs through the box's cron. Code tasks get a fresh worktree and end in a PR;
  knowledge tasks keep updating one folder, either a local git repo or a GitHub repo the
  skill can create (private by default) and push to. State lives in `~/.agent-orchestrator`; the crontab is rebuilt
  from it on every box start.
- `create-dogfooding`, `perform-dogfooding`, `update-dogfooding`: dogfooding for any repo
  (library, CLI, app, service). `create-` writes a spec of intended behavior into the repo's
  `.dogfooding/` (or `~/.dogfooding/<owner>/<repo>/`): one Markdown file per feature, scenarios
  with stable IDs, P0/P1/P2 priority, provenance and dependencies. `perform-` runs the scope you
  name ("P0 only", "the deploy flow", "full"), marks scenarios behind a failure as blocked, and
  writes a Markdown report with reproduction steps and evidence to the gitignored
  `.dogfooding/runs/`. It offers an HTML version at the end. `update-` reconciles the spec
  with product changes, but only after you approve its proposal; agents are told to propose
  it whenever they change product behavior. The format and the shared helper live in
  `create-dogfooding/` (`references/format.md`, `scripts/dogfood-context.sh`). Design:
  `docs/dogfooding-spec.md`.

Edits apply to the next session without a rebuild. A newly added skill folder is linked on
the next start: `./box restart box`. The agents cannot modify these files.

## Priming toolchains

The image does not ship Nix (with the Logos cache), Rust, the cargo tools (just, nextest, taplo,
machete, deny, leptos) or RISC0. They are installed on demand by `~/prime.sh`, which the
agents are told to run before working on a project that needs them. To run it yourself:
`./box exec box ~/prime.sh`.

It is idempotent, so re-running is cheap. Its installs live in the container, not in the
bind-mounted home: they survive restarts but not a rebuild or `--force-recreate`. RISC0 is
skipped on arm64, which rzup does not support.

## After pulling changes

```bash
git pull
./box up -d --build --force-recreate
./box logs -f box
```

Use `--build` whenever `Dockerfile.box`, a script it copies or `web/` changed;
`--force-recreate` whenever `docker-compose.yml` or `.env` changed. Both together is always
safe.

Then check it took:

```bash
./box ps    # Up, not Restarting
./box exec box env | grep -E 'CLAUDE_CODE_SANDBOXED|IS_SANDBOX'   # both 1
```

Logs should show the remote-control banner, with no `Enable Remote Control? (y/n)` prompt
left hanging and no `Workspace not trusted`. The logins survive rebuilds; if one is somehow
lost, run the login command again.

`.env` is not tracked by git. It used to be: on a clone made before that change, copy
`.env` aside before `git pull` and put it back afterwards, since the pull removes it.

### From a version with a public website

The website used to be open to everyone. After updating:

1. Set the password: `./box exec box web set-password`. The site stays locked until you do.
2. In Cloudflare, purge the cache once (Caching → Configuration → Purge Everything). It may
   still hold images, scripts and styles from when they were public.

On its first start the box moves existing reports from `~/www/<slug>/` to
`~/www/report/<slug>/`. Their old addresses redirect, but everything is now private, so links
you sent before ask for the login. Share those reports again to get links that work.

## Moving from the separate boxes

This repo used to have a `claude` box and a `codex` box, with homes in `claude-box/` and
`codex-box/`. Nothing deletes or moves those folders, and git keeps ignoring them, because
they hold logins and private keys.

1. Stop and remove the old containers **before starting the new box**. They keep running
   otherwise, and one that shares the `TUNNEL_TOKEN` keeps publishing its `~/www` without a
   login:

   ```bash
   docker stop claude-box codex-box
   docker rm claude-box codex-box
   ```

2. Build and start `box`, log in to Claude and to Codex again, and set the website password
   (see [Running the box](#running-the-box)).
3. Copy what you want to keep into `ai-box/`: `www`, `reports`, `.agent-orchestrator`,
   `.dogfooding` and your project folders. The files belong to root, so on Linux and WSL use
   `sudo`. This keeps anything already in the new home:

   ```bash
   sudo cp -an claude-box/www claude-box/reports ai-box/
   ```

   Copied files may contain absolute `/claude-box` or `/codex-box` paths, for example in
   scheduled runs under `.agent-orchestrator`; change them to `/ai-box`.
4. Restart the box (`./box restart box`), which moves copied reports to `/report/` and picks up
   scheduled runs.
5. If commit signing is on, register the new box's key on GitHub
   (see [Signed commits](#signed-commits)).

Delete `claude-box/` and `codex-box/` yourself once you have everything you need.

## Environment

`.env` (gitignored, optional) is loaded into the box. Copy `.env.example` and fill
in what you need — a `GH_TOKEN`, git identity, and so on. `HOME`, `CLAUDE_CONFIG_DIR`,
`CODEX_HOME` and `TERM` come from `docker-compose.yml` and win over anything set here.

Do not put `ANTHROPIC_API_KEY` in it: Remote Control requires claude.ai subscription OAuth,
and an API key overrides the stored login. Likewise leave out `OPENAI_API_KEY`: Codex
remote control needs the ChatGPT login.

Changes to `.env` need a recreate, not a restart: `./box up -d --force-recreate`.

## Windows (WSL2 + Docker Desktop)

```bash
wsl -d Ubuntu
```

This opens the Ubuntu shell from PowerShell or Windows Terminal; if `Ubuntu` is not found,
`wsl -l -v` lists the installed names.

Run everything from that shell. The commands in this README then work unchanged.

1. Install WSL with Ubuntu (`wsl --install -d Ubuntu`) and Docker Desktop with the WSL 2
   backend. In Docker Desktop, turn on Settings → Resources → WSL integration → Ubuntu, and
   Settings → General → "Start Docker Desktop when you sign in". The box restarts with
   Docker (`restart: unless-stopped`), so it comes back after a reboot.
2. In the Ubuntu shell, clone with WSL's own git, into WSL's filesystem:
   `git clone <url> ~/ai-box && cd ~/ai-box`. Do not use `/mnt/c/...`: the box's home is
   bind-mounted from the repo and needs symlinks, Unix sockets and private key permissions,
   which Windows drives don't provide. `./box` refuses to run there, and also refuses when
   scripts have Windows (CRLF) line endings.
3. The box name defaults to the Windows computer name (e.g. `DESKTOP-ABC123-box`). Set
   `BOX_HOST` in `.env` to choose another.

On the WSL side, files the box writes into `ai-box/` are owned by root: use `sudo` to read or
delete them, or go through the box (`./box exec box cat ~/...`). From Windows Explorer the repo is at
`\\wsl$\Ubuntu\home\<you>\ai-box`.

The box runs in the WSL VM, which gets half the machine's RAM by default. If `~/prime.sh`
or large builds get killed, raise it in `%UserProfile%\.wslconfig`, then run
`wsl --shutdown` and restart Docker Desktop:

```ini
[wsl2]
memory=24GB
```

### How Docker reaches WSL

Docker Desktop runs the Docker engine in its own WSL distro (`docker-desktop`). It installs
nothing inside Ubuntu: with WSL integration on, it links `docker` and `docker compose` into
Ubuntu, and they talk to that engine. Images and containers built from Ubuntu therefore show
up in the Docker Desktop window, and the containers keep running after the Ubuntu terminal
closes. The link only works while Docker Desktop is running with integration on for the
distro you are in.

`The command 'docker' could not be found in this WSL 2 distro` means the link is broken:
integration is off for this distro, or Docker Desktop restarted (after an update or
"Apply & restart") while this terminal was open. Fix it:

1. Docker Desktop → Settings → Resources → WSL integration: turn on the distro you use
   (e.g. Ubuntu) → Apply & restart.
2. In PowerShell: `wsl --shutdown`, then open a new Ubuntu terminal.
3. Check: `docker version` shows both Client and Server.

If it still fails, `wsl -l -v` (PowerShell) should list your distro with VERSION 2, and
`readlink -f "$(command -v docker)"` (Ubuntu) should point into
`/mnt/wsl/docker-desktop/`. A command that failed this way did nothing, so re-run it,
including any `./box up -d --force-recreate` meant to pick up `.env` changes.

Edit `.env` from Ubuntu or through `\\wsl$`, and check its name with `ls -la .env*`:
Windows hides extensions, so a file made in Explorer can end up as `.env.txt`, which the
box silently ignores.
