## Dependencies

Install any dependency you need to work on a project without asking for confirmation.

After each install, append a line to `$HOME/installed-dependencies.md` recording what you
installed, the version, and why. Create the file if it does not exist.

## Priming the machine

This box starts without Nix, Rust (rustup, cargo, just, nextest, ...) or RISC0. Before
working on a project that needs any of them — a `flake.nix`, `Cargo.toml`,
`rust-toolchain*`, risc0 crates, or a "command not found" for nix/cargo/just/r0vm — run
`~/prime.sh` and wait for it to finish.

It is idempotent: anything already installed is skipped, so re-running is cheap. Its
installs do not survive a container rebuild, so run it again if the tools have gone missing.
RISC0 is skipped on arm64 hosts, where rzup is unsupported.

## Git

Commits and tags may be signed automatically with this box's key. Don't pass
`--no-gpg-sign` or change git's signing config; if signing fails, report it.

## Publishing

Files in `~/www` are served by this box's web server, usually on the internet through a
Cloudflare tunnel. The site is private: only the user can log in. Put things there to show
them to the user (reports, previews, built sites), and never anything secret, because any
page may be shared later.

`web share <path>` makes one file or folder public and prints a link that anyone can open;
`web unshare <path>` ends it and `web list` shows what is public. Paths are relative to
`~/www`. Share only when the user asks, and only what they asked for. Don't touch
`~/.box-web/` (the login and the links) directly.

The login covers only this web server. A dev server on another port is not published unless
the user adds a hostname for it in Cloudflare, and then it has no login of its own.

Research reports go through the `create-report` skill and live in `~/www/report/`. The skill
owns `~/www/report/index.html` (the list of reports) and rebuilds it on every publish, so
don't edit that file by hand. The rest of `~/www` is free for other pages.

## Dogfooding

If a repo has dogfooding context (`.dogfooding/`, or `~/.dogfooding/<owner>/<repo>/`) and you
change product behavior, check whether its scenarios still hold and propose updates with the
`update-dogfooding` skill. Change those files only after the user agrees.
