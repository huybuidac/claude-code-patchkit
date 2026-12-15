# claude-patch

Community-contributed binary patches for [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) — unlock hard-coded limitations without waiting for upstream changes.

> **Disclaimer**: This is unofficial and not supported by Anthropic. It modifies the Claude Code binary. Use at your own risk. Keep backups and know how to reinstall Claude Code.

<img width="1264" height="516" alt="image" src="https://github.com/user-attachments/assets/dbcb6e46-e1d4-4f9e-9708-1afbedae3efe" />


## Install

### Option A: Agent Skills CLI (works with Claude Code, Cursor, Copilot, etc.)

```bash
npx skills add huybuidac/claude-code-patchkit -g
```

> The `-g` flag installs globally (user-level) so the skill is available in all projects. Without it, the skill is only available in the current project.

### Option B: Claude Code plugin system

```
/plugin marketplace add huybuidac/claude-code-patchkit
/plugin install claude-patch
```

## Prerequisites

- **Node.js (LTS) on PATH** — all platforms; scanning and patching run through one Node tool
- `codesign` on macOS (ships with Xcode Command Line Tools)
- Claude Code installed as a native binary, and write permission to it

Platforms: macOS arm64 (tested) / x86_64 (expected), Windows 11 arm64 (tested) / 10-11 x64 (expected), Linux (untested).

## Usage

Inside a Claude Code session:

```
/claude-patch                               # Interactive mode
/claude-patch apply subagent-model          # Apply specific patch
/claude-patch apply auto-compact-by-model   # Claude ≈400K, GPT ≈300K
/claude-patch apply code-mode-gateway       # Code Mode through a gateway/proxy
/claude-patch revert subagent-model         # Revert to backup
/claude-patch status                        # Show all patch states
```

## Available Patches

| Patch | Description | Risk |
|-------|-------------|------|
| [subagent-model](skills/claude-patch/patches/subagent-model.md) | Unlock `model` param on Agent tool — use any model id per-call (JS builds and AOT builds) | Low |
| [auto-compact-by-model](skills/claude-patch/patches/auto-compact-by-model.md) | Model-aware extended-context compact targets: Claude ≈400K, GPT ≈300K | Medium |
| [free-opus](skills/claude-patch/patches/free-opus.md) | Drop the Opus-5-only `heron_brook` section that forbids spawning subagents/workflows | Low |
| [resume-model](skills/claude-patch/patches/resume-model.md) | Keep a session's model on `--resume` when this build does not recognise the id | Medium |
| [code-mode-gateway](skills/claude-patch/patches/code-mode-gateway.md) | Allow Code Mode (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE`) through a gateway, proxy, or third-party provider (JS builds and AOT builds) | Low |

### Freeing Opus 5 from the delegation ban

On `claude-opus-5` only, Claude Code injects a prompt section (`heron_brook`, gated on the `opus_5_prompt_bundle` capability) reading *"Do not call the AgentTool unless the user requested it / Do not use workflows or deep-research unless the user requested it"* — upstream [#80988](https://github.com/anthropics/claude-code/issues/80988). Agents read it as user authority and overrule project skills that mandate parallel dispatch, which costs context isolation, not just speed. No env var or `settings.json` key reaches it, and the `CLAUDE_INTERNAL_FC_OVERRIDES` hatch is dead code as of 2.1.233.

```bash
node skills/claude-patch/patches/patch-bin.js apply --patch free-opus
# restart Claude Code, then:
claude -p --model opus "Does your system prompt contain the phrase 'unless the user requested it'? YES or NO."
```

Optionally add `CLAUDE_CODE_THISTLE_GREBE=default` to pin the separate delegation-steer experiment away from its `no_nudges` / `counter_steer` arms — see the patch doc for what that is and is not worth.

### Code Mode through a gateway

Code Mode replaces the ordinary tools with a `REPL` tool. Claude writes a JavaScript script that calls Bash, Read, Edit, MCP tools and so on, so many tool calls run within one model turn. Runs that are mostly tool calls finish much faster. With `ANTHROPIC_BASE_URL` pointing anywhere but `api.anthropic.com`, every launch refuses it:

```
Code Mode (experimental) isn't available: it isn't offered yet through a gateway or proxy, or with Claude for Government.
```

The mode itself is client-side, and no setting skips the check. The patch cuts the provider check at all six sites and leaves the credentials, compliance, model and killswitch gates alone. Two of those sites run only in the interactive TUI, so verify there and not just with `claude -p`:

```bash
node skills/claude-patch/patches/patch-bin.js apply --patch code-mode-gateway
# restart; with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 the TUI should say
#   "Code Mode (experimental) is on"
```

Tested on 2.1.332 macOS arm64 through a gateway.

### Model-aware auto-compaction

The `auto-compact-by-model` patch targets Claude Code’s central compaction resolver (functionally tested on 2.1.208; derivation verified through 2.1.233). For models whose resolved context ceiling is above 200K, it sets internal windows that normally trigger at approximately:

- `claude-*`: **400K actual context tokens**
- `gpt-*`: **300K actual context tokens**

A numeric `CLAUDE_CODE_AUTO_COMPACT_WINDOW` remains the fallback for other models. Matched extended-context Claude/GPT rules take precedence, so an existing global value can stay configured for standard or unknown model families. `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` may still compact earlier.

The patch creates a backup plus a revert sidecar, and requires a Claude Code restart because running processes keep the old executable mapped.

## How It Works

Claude Code is distributed as a bun-compiled binary with embedded JS bundles. Some behaviors are locked behind hard-coded Zod schemas. This is an Agent Skill — Claude reads the patch definitions and runs the procedure with your confirmation before any write. Each apply is a **length-preserving byte swap**:

1. **Derive the anchor** — see below
2. **Context guards** — stable strings before and after must match, and any variable binding the replacement depends on must be proven, not assumed
3. **State detection** — unpatched / patched / abnormal, before acting
4. **Backup** — `<binary>.bak.<timestamp>`, plus a `<binary>.rtk-<patch>.json` sidecar recording the original bytes
5. **Verified write** — each offset is checked against its expected bytes before being overwritten, so a stale offset aborts instead of corrupting the binary
6. **Signature** — ad-hoc codesign on macOS; on Windows Authenticode becomes `HashMismatch` (binary still runs)
7. **Bytecode** — since 2.1.250, also disable the JSC bytecode cache of the patched module (see below)
8. **Self-verify** — re-scan and confirm the marker count, and that nothing shadows it

### Anchors are derived, not hardcoded

The bundler renames minified identifiers every few builds. A hardcoded anchor then matches 0 times — indistinguishable from "the feature was removed" — so routine drift looks like a broken fingerprint. Real examples from `subagent-model`: `.enum([...])` → `xr([...])` → `Mr([...])`, and then at 2.1.318 `B(VFi)`, where the alias array was hoisted into a constant in another chunk. Since then every release has renamed at least one identifier (`B(VFi)` → `B(C8i)` → `B(Z6a)` → `U(d6l)`), and the derived anchor absorbed every one without a code change.

So each patch derives its anchor at scan time from landmarks that don't move: string literals the product ships (`.describe()` text, `source:"…"` labels) and positional locals the bundler assigns by position rather than name. The patch definitions document the derivation rule instead of the bytes.

This also covers **bundle multiplicity** — the JS bundle is embedded 1 or 2 times depending on platform/version (macOS ≤ 2.1.132 = 2, ≥ 2.1.133 = 1, Windows = 1). Landmarks are counted, never asserted.

### Bytecode shadowing

Since **2.1.250** the binary ships a JSC bytecode copy of each module and runs *that* instead of the JS source. A source-only patch then leaves its marker in the file and changes nothing. `apply` therefore also zeroes the bytecode-slice length of the one module holding the patch site. bun then compiles that module from source, which is the copy the patch edits, and every other module keeps its bytecode. `scan` reports a shadowed marker as `patched-inert` rather than `patched`.

**A marker count is not proof a patch works.** Each patch doc lists a behavioural check, for example `claude mcp serve` + `tools/list` for `subagent-model`, or the TUI notice for `code-mode-gateway`.

### AOT builds (2.1.339+)

From 2.1.339 Claude Code is compiled ahead of time (`bun build --compile --aot`) into native ARM64 code, with no JS source left to edit. `patch-bin.js` detects this and delegates **`subagent-model`** and **`code-mode-gateway`** to [`aot.js`](skills/claude-patch/patches/aot.js), which rewrites a few native instructions:

- `subagent-model`: 2 instructions;
- `code-mode-gateway`: 11 call sites, or 9 with `--no-continuity`, which keeps `--resume` of Code Mode sessions refused.

The sites are still derived, not hardcoded: from plaintext string constants in the image to the functions that load them, then checked against exact instruction shapes. A census of every call to the gated predicates makes an unexpected build scan `abnormal` instead of being half-patched.

Tested on 2.1.339, 2.1.345 and 2.1.347, macOS arm64 only. The other patches have no native version; to keep them, stay on **2.1.337**, the last release with JS source. Details are in [SKILL.md](skills/claude-patch/SKILL.md#aot-compiled-binaries-21339).

### Windows specifics

`claude.exe` is locked while running, so writes go to a copy that then takes the original's path — renaming a running image only updates the directory entry. Restart Claude Code afterwards, and clean up any `*.replacing.*` file once the old process has exited.

## Safety

- Never patches without explicit user confirmation
- Aborts if fingerprint doesn't match (schema changed in new version)
- Always creates backup before modifying
- Re-applies required per Claude Code update (new binary = clean slate)

## Contributing

1. Copy [`skills/claude-patch/patches/TEMPLATE.md`](skills/claude-patch/patches/TEMPLATE.md)
2. Register the derivation in [`patch-bin.js`](skills/claude-patch/patches/patch-bin.js) and document the rule in your `.md`
3. Test on at least 2 Claude Code versions
4. Submit a PR

### Requirements

- Anchor **derived** from a stable landmark — not a pasted byte sequence containing minified names
- Length-preserving replacement, ideally referencing only positional locals (they survive renames)
- A guard that *proves* whatever the replacement assumes about the surrounding code
- Unique, permanently stable marker string for state detection
- Tested version list, distinguishing functionally tested from structurally verified

## Platform Support

- macOS arm64 (Apple Silicon) — tested
- macOS x86_64 — should work (untested)
- Windows 11 arm64 — tested
- Windows 10/11 x64 — should work (untested)
- Linux — binary layout may differ, contributions welcome

## Recovery

- Normal route: `/claude-patch revert <patch>`, or `node patch-bin.js revert --patch <patch>`. It prefers the `<binary>.rtk-<patch>.json` sidecar (exact reverse-patch), falls back to a content-validated `<binary>.bak.<timestamp>`, and snapshots `<binary>.preRevert.<ts>` first.
- **Keep the sidecar.** A patched binary alone cannot reconstruct a drifted minified alias — only its length survives.
- **Don't restore a backup by size or filename.** On macOS the backup is Apple-signed while the patched binary is ad-hoc signed, so sizes legitimately differ; and Claude Code re-bundles within a dot-version, so same name ≠ same build. Let `revert` validate it by content.
- Clean up Windows `*.replacing.*` files after Claude Code has exited (they may stay on disk while the old process is still mapped)
- To reinstall Claude Code: delete the install dir (`~/.local/share/claude/` on Unix, `%USERPROFILE%\.local\bin\claude.exe` on Windows) and re-run the installer

## License

MIT
