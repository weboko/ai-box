// The few pages the gateway writes itself.
const escape = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    :root { color-scheme: light dark; --bg: #f9f9f7; --card: #fff; --ink: #0b0b0b; --ink-2: #52514e; --line: rgba(11, 11, 11, .2); --accent: #2468bd; --bad: #b3261e; }
    @media (prefers-color-scheme: dark) { :root { --bg: #0d0d0d; --card: #1a1a19; --ink: #f0efec; --ink-2: #c3c2b7; --line: rgba(255, 255, 255, .25); --accent: #2f6fc2; --bad: #ff8a80; } }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.25rem; background: var(--bg); color: var(--ink); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
    main { width: min(100%, 22rem); }
    h1 { font-size: 1.6rem; margin: 0 0 1rem; letter-spacing: -.01em; }
    p { color: var(--ink-2); margin: 0 0 1rem; }
    label { display: block; margin-bottom: .35rem; }
    input, button { font: inherit; width: 100%; padding: .65rem .8rem; border-radius: 8px; border: 1px solid var(--line); }
    input { background: var(--card); color: var(--ink); margin-bottom: .9rem; }
    button { background: var(--accent); color: #fff; border-color: transparent; font-weight: 600; cursor: pointer; }
    :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    code { display: block; padding: .7rem .8rem; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--ink); font-size: .85rem; overflow-wrap: anywhere; }
    .error { color: var(--bad); }
  </style>
</head>
<body>
  <main>
${body}
  </main>
</body>
</html>
`;

export const loginPage = (next, error) => page("Log in", `    <h1>Log in</h1>
${error ? `    <p class="error" role="alert">${escape(error)}</p>\n` : ""}    <form method="post" action="/_box/login">
      <input type="hidden" name="next" value="${escape(next)}">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
      <button type="submit">Log in</button>
    </form>`);

export const lockedPage = page("Locked", `    <h1>This site is locked</h1>
    <p>No password has been set yet. On the machine that runs the box, run:</p>
    <code>./box run --rm box web set-password</code>`);

export const errorPage = (title, text) => page(escape(title), `    <h1>${escape(title)}</h1>
    <p>${escape(text)}</p>`);
