# gdscript-lsp

A Claude Code plugin that connects Claude Code to the GDScript language server built into the Godot 4 editor. When Claude edits a `.gd` file, the errors and warnings the Godot editor reports for that file are passed back to Claude. Hover, go-to-definition, references and symbol requests are forwarded to the editor as well.

```
Claude Code <-stdio-> bridge/gdscript-lsp-bridge.mjs <-TCP 6005-> Godot editor (already open)
```

The whole plugin is one Node script (`bridge/gdscript-lsp-bridge.mjs`) with no dependencies, plus the plugin manifest in `.claude-plugin/marketplace.json`.

## How this was made

I'm a game designer, not a programmer. I designed this plugin and directed the work; the code was written by Claude Code agents in my Godot setup and checked by a reviewer agent and a test harness.

## Status

This has been checked against a fake Godot language server (a test harness that passed 15 of 15 checks) and in a real Claude Code session talking to that fake server, where a diagnostic reached the model. **It has not yet been tested against a live Godot editor.** The harness is not included in this repository. It has only been run on Windows. Please open an issue if it misbehaves with a real editor.

## Why it exists

Two GDScript plugins for Claude Code already exist, and this one borrows its design from both (both are MIT licensed):

- [twaananen/claude-code-gdscript](https://github.com/twaananen/claude-code-gdscript): on Windows its bridge did not start for me, because its "am I the main module" check compares `import.meta.url` with `process.argv[1]`, and those do not match there. Its auto mode also starts a headless Godot process per project, and in my setup those processes kept running after the session ended.
- [Sods2/claude-code-gdscript-lsp](https://github.com/Sods2/claude-code-gdscript-lsp): it needs an `npm link` step to install, and it has no check for which project a file belongs to.

That second point matters because Godot parses any file it is handed against the project the editor has open. If you work on two Godot projects and send a file from project A to an editor that has project B open, you get false errors such as "identifier not declared". This plugin adds a guard for that case.

## How it behaves

- **Attach only.** It never starts Godot. It connects to an editor you already have open, at `127.0.0.1:6005` by default. With no editor running, it still answers Claude (with empty results) and tries to connect again every 3 seconds. When an editor appears, it runs its own handshake with it and re-sends the files Claude has open. If the editor closes, it waits for the next one.
- **Project guard.** Before a file is sent to the editor, the bridge finds the nearest `project.godot` above that file and compares it with the project the editor has open. If they differ, the file is not sent, Claude gets no diagnostics for it, and a line like `skip <file>: belongs to <X>; the editor on :6005 has <Y> open` is written to stderr. No diagnostics is better than wrong ones.
- **Diagnostics arrive the turn after an edit.** The editor publishes diagnostics asynchronously, so Claude usually sees them on its next turn rather than in the same response as the edit.
- **`.gd` files only.** Godot's language server does not handle `.gdshader` files.

## Requirements

- Claude Code with plugin support.
- Node.js on your PATH. The script uses only built-in modules. It has been run on Node 24; Node 18 or newer is recommended.
- A Godot 4.x editor open on the project you are working in. The editor runs its language server automatically. The port is set under Editor Settings > Network > Language Server > Remote Port and defaults to 6005.

## Install

From GitHub:

```
claude plugin marketplace add CDickensonGMaker/gdscript-lsp
claude plugin install gdscript-lsp@local-godot-tools --scope user
```

Or from a local clone:

```
claude plugin marketplace add /path/to/gdscript-lsp
claude plugin install gdscript-lsp@local-godot-tools --scope user
```

Restart Claude Code afterwards. Language server changes only take effect after a full restart.

To update later, run `claude plugin marketplace update local-godot-tools`, reinstall the plugin, and restart Claude Code.

## Settings (optional environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `GODOT_LSP_PORT` | `6005` | Must match the editor's Remote Port setting. |
| `GODOT_LSP_HOST` | `127.0.0.1` | Host the editor's language server listens on. |
| `GODOT_LSP_RETRY_MS` | `3000` | How often to look for an editor, in milliseconds. |
| `GODOT_LSP_DEBUG` | `false` | Set to `true` for verbose stderr output (visible with `claude --debug`). |

## Limitations

- Not yet tested against a live Godot editor (see Status).
- Only run on Windows so far. Nothing in the code is Windows-specific, but macOS and Linux are untested.
- It connects to one editor at a time, on one port. If you have two Godot editors open, only the one listening on the configured port is used, and files from the other project are skipped by the project guard.
- Path comparison in the project guard ignores letter case. On a case-sensitive file system, two project folders whose paths differ only by case would be treated as the same project.
- Sessions with no Godot editor open (for example headless or CI runs) get no diagnostics. That is by design.

## License

MIT. See [LICENSE](LICENSE).
