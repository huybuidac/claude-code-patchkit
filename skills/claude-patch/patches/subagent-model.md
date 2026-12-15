# Patch: subagent-model

Unlock the `model` parameter on the Agent/Task tool from a fixed model-alias enum to a plain string — enabling per-call model selection with full model IDs.

## Metadata

| Field | Value |
|-------|-------|
| Author | @huybuidac |
| Version | 2.0.0 |
| Tested versions | 2.1.116 → 2.1.337 macOS arm64 (JS source); 2.1.339, 2.1.345, 2.1.347 macOS arm64 (AOT, via `aot.js`); 2.1.x Windows arm64 (see [Changelog](#changelog)) |
| Risk level | low |
| Reversible | yes (sidecar reverse-patch, or backup) |
| Platforms | macOS (arm64/x86_64), Linux, Windows (arm64/x64) |

## Usage

```bash
node patch-bin.js scan   --patch subagent-model   # state, derived anchor, guards
node patch-bin.js apply  --patch subagent-model
node patch-bin.js revert --patch subagent-model
```

Add `--bin <path>` to target a binary other than the resolved `claude`. See [patch-bin.js](patch-bin.js) for what apply/revert do on each platform.

## Motivation

Claude Code hard-codes a Zod enum of model aliases in the Task tool's `inputSchema`. Passing a specific model ID (e.g. `claude-haiku-4-5-20251001`, `claude-opus-4-6[1M]`) is rejected at schema validation before reaching the API. The official `CLAUDE_CODE_SUBAGENT_MODEL` env var applies globally; this patch opens the gate for **per-call** selection.

## Scope: this enum is the only per-call gate

Re-verified through 2.1.233. The Agent/Task tool exposes **exactly one** model restriction — the Zod enum this patch targets. The `["sonnet","opus","haiku","fable"]` alias list appears 4× in the binary; the other three are a base constant (`vxd`) and two `/model`-picker label maps — data and UI, not gates.

Claude sometimes says things like *"gpt-5.5 isn't reachable from this session's Agent tooling"*. That is **not** a hard-coded string (grep for `Agent tooling` / `isn't reachable` → 0 hits); it is the model paraphrasing the enum it reads from the tool schema on an **unpatched** binary — usually one an auto-update just reset. Patching turns the enum into a plain string, the schema stops advertising a list, and the warning stops.

**Separate path, not this patch's concern:** the session-level validators governing `--model`, the `/model` picker, and the advisor — `Ya` (org `availableModels` allowlist), `GJt` (async validate → live server probe), `Osa`/`restrictedModel` (startup resolution). They never touch the Agent tool. Bypassing an org allowlist would be a separate patch against `Ya`.

## Fingerprint — derived, never hardcoded

The patch site has been rewritten by the minifier three times, and every hardcoded anchor has eventually matched 0 times (which state detection reports as "abnormal — fingerprint changed"). The anchor is therefore **derived** from the only thing that has never moved: the `.describe()` text of the sibling `subagent_type` field.

**Landmark** (`LM`, stable 2.1.116 → 2.1.233):

```
.optional().describe("The type of specialized agent to use for this task"),model:
```

**Derivation** — one pass, no version knowledge required:

| Step | Rule |
|---|---|
| 1 | Find every `LM`. The occurrence count **is** the bundle multiplicity. |
| 2 | **anchor** = bytes from the end of `LM` up to the next `.optional().describe(` |
| 3 | **stringExpr** = bytes between the preceding `subagent_type:` and the start of `LM` |
| 4 | post-guard: `Optional model override for this agent.` must appear within ~160 bytes after `.optional().describe(` |
| 5 | validate `anchor` against `^[\w$.]{0,12}\(\["sonnet","opus","haiku"(,"fable")?\]\)$` and `stringExpr` against `^[\w$.]{1,16}\(\)$` |
| 5b | **or** the hoisted form `^[\w$.]{0,12}\(<ID>\)$` — accepted only if the binary defines `<ID>=["sonnet","opus","haiku"(,"fable")?]` (preceded by a non-identifier byte). An unresolved reference is not an anchor. |

Why step 3 is safe: `subagent_type` is an unconstrained string schema declared in the **same statement**, so its factory expression is already proven valid in that exact lexical scope — it drops straight in where the enum was, with no separate lookup.

What the derivation yields per era (one rule, all eras):

| Version | anchor (derived) | stringExpr | len |
|---|---|---|---|
| ≤ 2.1.169 | `h.enum(["sonnet","opus","haiku"])` | `h.string()` | 33 |
| 2.1.170–2.1.223 | `v.enum(["sonnet","opus","haiku","fable"])` | `v.string()` | 41 |
| 2.1.224 | `xr(["sonnet","opus","haiku","fable"])` | `N()` | 37 |
| 2.1.233 | `Mr(["sonnet","opus","haiku","fable"])` | `F()` | 37 |
| 2.1.318 | `B(VFi)` — `VFi=["sonnet","opus","haiku","fable"]` hoisted into another chunk | `o()` | 6 |

Five things have drifted independently — all are **outputs** of the derivation, never inputs:

1. **Enum content/length** — `"fable"` added at 2.1.170 (32 → 40 bytes of enum call).
2. **Call form** — method-chain (`X.enum([...])`) → destructured direct call (`xr([...])`) at 2.1.224, consistent with Zod's tree-shakable API.
3. **Minified aliases** — `h`/`v`/`xr`/`Mr` and `h.string()`/`N`/`F`, roughly every few builds.
4. **Quote style of the following `.describe()`** — flipped `"` → backtick at 2.1.176 when the text gained an apostrophe. The post-guard matches the prefix `.optional().describe(` plus the stable text, never the quote byte.
5. **Hoisting** — at 2.1.318 the array became an exported module constant, imported by the Agent chunk. `VFi` has exactly one use (this schema).

Bundle multiplicity is also unstable (macOS 2 instances ≤ 2.1.132, 1 since 2.1.133; Windows always 1) — hence step 1 counts rather than asserts.

## Replacement

```
replacement = stringExpr + "/*RTK-SUBAGENT-PATCH*/" right-padded with spaces to len(anchor)
```

Length-preserving by construction; needs `len(stringExpr) + 22 <= len(anchor)`. That held for every inline era (tightest is ≤ 2.1.169: 10 + 22 = 32 ≤ 33) but **not** for the hoisted anchor (`B(VFi)` = 6 bytes). Then the replacement is the **bare** `stringExpr` padded with spaces, and the padding is the marker:

```
replacement = stringExpr right-padded with spaces to len(anchor)     # needs len(anchor) > len(stringExpr)
model:o()   .optional().describe(`Optional model override…          # 2.1.318
```

A minifier never emits whitespace before `.optional()`, so `<stringExpr> +` in the slot after the landmark (with the post-guard intact) is counted as a marker by shape (`patchedUnmarked`). `grep RTK-SUBAGENT-PATCH` finds nothing on such a binary — use `scan`.

Result on 2.1.233:

```
model:F()/*RTK-SUBAGENT-PATCH*/            .optional().describe(`Optional model override…
```

Trailing spaces before `.optional()` are legal JS. The marker `RTK-SUBAGENT-PATCH` is identical in every era — only the padding width differs — so it detects a patched binary regardless of which version applied it. ("RTK" is a legacy name, kept for compatibility with already-patched binaries.)

## State detection

| Anchor count | Marker count | Bytecode slice | State | Action |
|---|---|---|---|---|
| ≥ 1 | 0 | any | **Unpatched** | Patch all; expect marker == anchor count |
| 0 | ≥ 1 | empty | **Patched** | Skip |
| 0 | ≥ 1 | non-empty | **Patched-inert** | Re-run `apply` — the write landed on code that never runs |
| ≥ 1 | ≥ 1 | any | **Abnormal** (mixed) | Abort — partial/concurrent patch |
| 0 | 0 | any | **Abnormal** | Abort — landmark gone, re-inspect the binary |

`scan` exits 1 on `abnormal` and `patched-inert`. Its `--json` adds `landmarkCount`, `stringExpr`, `replacement`, per-site `preMatch`/`postMatch`, and `bytecode` (module name, record index, slice length) — enough to diagnose a new drift without a hex editor.

## Verification

```bash
node patch-bin.js scan --patch subagent-model
# after apply: State: patched   Anchor count: 0   Marker count: N (bundle multiplicity)
#              Bytecode: /$bunfs/root/chunk-….js rec#N len=0 (disabled)
```

Marker counts are necessary, not sufficient — see [Bytecode shadowing](../SKILL.md#bytecode-shadowing). The zero-token behavioural check reads the live schema straight out of the binary:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
| "$BIN" mcp serve | grep -o '"model":{[^}]*}'
# patched:   {"description":"Optional model override…","type":"string"}
# unpatched: …,"enum":["sonnet","opus","haiku","fable"],…
```

Functional test — in a fresh session, spawn an Agent with a full model ID (`model: "claude-haiku-4-5-20251001"`). It should be accepted instead of failing schema validation.

## Post-patch behavior

- The `model` field accepts any string at the Task tool input layer.
- **Restart the session after applying.** Versions 1.2.0–1.7.1 of this doc claimed no restart was needed, on the strength of one 2.1.133 test; the only time that was re-checked (2.1.250) the session had in fact been restarted. Treat it as unknown and restart.
- The downstream resolver does substring matching: an ID containing `opus`/`sonnet`/`haiku` routes to that family (so `claude-haiku-4-5-20251001` works).
- IDs matching no family (e.g. `gpt-5.4-mini`) **silently fall back to parent-inherit** — not an API error. A typo will not announce itself; check usage or `--debug` if a subagent seems to run on the wrong model. Gateway-routed ids do reach their provider: on 2.1.250 a subagent launched with `gpt-5.6-luna[1M]` logged `gpt-5.6-luna` as its own model, not the parent's.

## Caveats

1. **macOS signing** — apply/revert re-sign ad-hoc; Gatekeeper may prompt on first launch.
2. **Windows signing** — Authenticode becomes `HashMismatch`. The binary still runs; SmartScreen/AppLocker may flag it depending on policy.
3. **Auto-update resets the patch** — every new version ships a fresh unpatched binary. Re-apply per version. Because the anchor is derived, a new build normally needs no doc change; only a change to the landmark text itself would.
4. **Keep the sidecar** — `<bin>.rtk-subagent-model.json` is what makes an exact revert possible after aliases drift; a patched binary alone cannot reconstruct them. It also holds `graphEdits`, the original bytecode-slice length; lose it and the module stays source-compiled after a revert.
5. **Startup cost** — the patched module compiles from source instead of loading bytecode: ~50 ms on 2.1.250 (3.9 MB chunk). Every other module keeps its bytecode.
6. **Backup rotation** — each apply leaves a ~290 MB `.bak.<ts>`. Prune: `ls -t "$BIN".bak.* | tail -n +3 | xargs -r rm`.

## AOT builds (2.1.339+)

There is no JS source to edit, so `patch-bin.js` delegates to `aot.js`, which rewrites two native instructions in the Agent schema builder:

| Site | Before | After |
|------|--------|-------|
| `model:argument` | `mov x0,x1` (alias array) | `mov x0,#0xa` (undefined) |
| `model:factory` | `bl <enum factory>` | `bl <string factory wrapper>` |

The builder is found as the one function that loads the `subagent_type`, `model` and `effort` descriptions in that order. The wrapper is the slow path that `subagent_type`'s inlined `string()` already calls. Derivation, fail-closed checks and the sidecar format are in SKILL.md, "AOT-compiled binaries". The same behavioural check applies: `mcp serve` + `tools/list` shows no `enum`, and an Agent call with a full model ID runs.

## Changelog

| Date | Version | Note |
|------|---------|------|
| 2026-12-15 | 2.0.0 | **Native patch for AOT builds** (`aot.js`), found independently by two sessions that ended up with the same two instructions. This corrects 1.9.5's "infeasible": calling the string factory's slow-path wrapper avoids the calling-convention mismatch, and the builder's shape guard falls back to a generic `.optional()`. Verified on 2.1.339, 2.1.345 and 2.1.347 macOS arm64: `tools/list` has no `enum`; an Agent call with `opus[1M]` ran on `claude-opus-5-5` and one with `claude-haiku-5-5[1M]` on `claude-haiku-5-5`, both through a real gateway; `revert` restores the code byte for byte. |
| 2026-12-15 | 1.9.5 | Applied to 2.1.337 macOS arm64 (`B(IZa)` → `n()   `), the last release that still ships JS source. Verified via `mcp serve` + `tools/list`: `model` is a bare string. **2.1.339+ is built with `bun --compile --aot`** (native code, no source), so this patch cannot apply there; on the native image the swap is also infeasible in principle, because the enum and string factories differ in calling convention and result layout. |
| 2026-12-01 | 1.9.4 | Applied to 2.1.333 macOS arm64 (380 MB), no derivation change needed. Enum factory `U` → `W`, hoisted constant `d6l` → `jfd`, string factory still `o` (`W(jfd)` → `o()   `). Bytecode rec#1068 zeroed. Verified via `mcp serve` + `tools/list`: the patched binary has no `enum`, the backup still does. |
| 2026-11-25 | 1.9.3 | Applied to 2.1.332 macOS arm64 (366 MB), no derivation change needed. All three names drifted: enum factory `B` → `U`, hoisted constant `Z6a` → `d6l`, string factory `r` → `o` (`U(d6l)` → `o()   `). Bytecode rec#1024 zeroed. Verified via `mcp serve` + `tools/list`: the patched binary has no `enum`, the backup still does. |
| 2026-11-18 | 1.9.2 | Applied to 2.1.327 macOS arm64 (338 MB), no derivation change needed. Both names drifted: the hoisted constant `C8i` → `Z6a` and the string factory `o` → `r` (`B(Z6a)` → `r()   `). Bytecode rec#903 zeroed. Verified via `mcp serve` + `tools/list`: the patched binary has no `enum`, the backup still does. |
| 2026-11-11 | 1.9.1 | Applied to 2.1.322 macOS arm64 (309 MB), no derivation change needed. The hoisted constant was renamed `VFi` → `C8i`; the hoisted-form rule resolved it first try (`B(C8i)` → `o()   `). Bytecode rec#799 zeroed. Verified via `mcp serve` + `tools/list`: patched binary shows `model` as a bare `{"type":"string"}`, while the backup still has the enum. |
| 2026-11-05 | 1.9.0 | **2.1.318 hoisted the enum array** into an exported constant (`VFi=["sonnet","opus","haiku","fable"]` in another chunk), so the slot became `B(VFi)`: landmark 1, anchor 0, state `abnormal`. The derivation now also accepts `<E>(<ID>)` once `<ID>` resolves to the alias array. 6 bytes cannot hold the 22-byte marker, so the replacement is the bare `o()` + 3 spaces and `scan` recognises the patched slot by shape. Bun 1.4.4 also changed what the bytecode `len` means (see SKILL.md); zeroing it still disables the cache. Verified via `mcp serve` + `tools/list`: before, `"enum":["sonnet","opus","haiku","fable"]`; after, bare `{"type":"string"}`. Revert on a copy restores the enum. |
| 2026-09-23 | 1.8.2 | Applied to 2.1.280 macOS arm64 (207 MB), no derivation change needed. Same `V`/`o` aliases as 2.1.274; bytecode still shadows (rec#480, 115128 → 0). Verified via `mcp serve` + `tools/list`: Agent `model` is a bare `{"type":"string"}`, no `enum`. |
| 2026-09-17 | 1.8.1 | Applied to 2.1.274 macOS arm64 (204 MB), no derivation change needed. The anchor derived to `V(["sonnet","opus","haiku","fable"])` / `o()` — aliases drifted again from 2.1.250's `le`/`i`, and the derived rule absorbed it first try. Bytecode still shadows (rec#518, 118048 → 0). Verified behaviourally, not by marker count: `mcp serve` + `tools/list` shows the Agent tool's `model` as a bare `{"type":"string"}` with no `enum`. |
| 2026-08-30 | 1.8.0 | **The 2.1.250 build began running a JSC bytecode copy of each module**, so this patch — which edits the JS source — was applied, reported `patched`, and did nothing. Found by A/B: writing a different marker into each of the two copies of a help string and running `--help` shows which one executes. `apply` now also zeroes the `bytecode` slice length of the module whose `contents` range holds the patch site, making bun compile that module's source; `scan` gained a `patched-inert` state so a shadowed marker can no longer read as success. Costs ~50 ms of startup. Verified end-to-end on 2.1.250 macOS arm64: apply → the Agent tool's `model` loses its enum and a subagent really runs on `gpt-5.6-luna[1M]`; repair of an already-inert binary; revert restores both the enum and the bytecode slice. Also corrected the long-standing "no restart required" claim, which had one 2.1.133 data point behind it and was never reproduced. |
| 2026-08-28 | 1.7.1 | Applied to 2.1.239 and 2.1.250 macOS arm64, no derivation change needed. Aliases drifted twice (`Lr`/`H` on 2.1.239 → `le`/`i` on 2.1.250) and 2.1.250 shrank the binary from 310 MB to 197 MB, but the landmark and 40-byte 4-enum are unchanged and the derived anchor matched first try on both. |
| 2026-05-06 | 1.0 | Initial — 2.1.116/119/121, 32-byte 3-alias enum, macOS 2-instance bundle. |
| 2026-05-08 | 1.1 | Windows port — 1-instance bundle, rename-swap for the file lock, Node scanner, signature left invalid. |
| 2026-05-09 | 1.2.0 | Bundle count made dynamic (2.1.133 switched macOS 2 → 1 instance, which the old `hits == 2` assertion called abnormal). Corrected post-patch behavior: no restart needed; unknown IDs silently inherit. |
| 2026-06-10 | 1.3.0 | 2.1.170 added `"fable"` to the enum (32 → 40 bytes); old anchor matched 0 times. |
| 2026-06-13 | 1.4.0 | 2.1.176 left the anchor identical but flipped the `.describe()` quote `"` → backtick (text gained an apostrophe), breaking the post-guard → made it quote-agnostic. Also fixed detection dying on clean binaries: `set -e` + `pipefail` + a no-match grep killed the script before its first echo. |
| 2026-07-07 | 1.5.0 | 2.1.198/2.1.201 byte-identical; no drift. Cataloged every model gate and documented that the Agent-tool enum is the only per-call one — the *"isn't reachable from this session's Agent tooling"* warning is the model paraphrasing an intact enum after an auto-update, not a new check. |
| 2026-07-15 | 1.5.1 | 2.1.210 verified, byte-identical. |
| 2026-08-08 | 1.6.0 | 2.1.224 changed the *call form*, not the content: Zod method-chains became destructured direct calls (`.enum([...])` → `xr([...])`, 40 → 37 bytes; `.string()` → `N()`). Anchor count read 0 → correctly aborted rather than patching blind. |
| 2026-08-15 | 1.7.0 | 2.1.233 drifted the aliases exactly as predicted (`xr` → `Mr`, `N` → `F`), so all three historical anchors matched 0 again. **Stopped hardcoding anchors**: anchor and replacement are now derived from the stable `subagent_type` landmark, one rule covering all four eras. Apply records the original bytes in a sidecar, since a patched binary alone cannot reconstruct a drifted alias. All shell/PowerShell scripts replaced by `patch-bin.js apply/revert`. Verified end-to-end on 2.1.233 macOS arm64: apply, stacked apply with auto-compact, independent revert of each, and a reverted binary byte-identical to the original outside the signature blob. |
