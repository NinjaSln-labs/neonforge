# NeonForge

> **Where you aim, I go; what you decide, I do.**
>
> **AI Problem Workbench for DeepSeek** — say what's blocking you, get it solved. Anything a computer can do: file organization, small tools, websites, system fixes, 0-to-1 deliveries.

NeonForge is **not an IDE and not a chatbot**. You describe a problem in plain language; NeonForge drives the engineering/design/orchestration internally — every step is guarded by **confirmation cards**, **step-by-step approval**, and **verifiable results**; when something is beyond digital reach, it delivers digital artifacts + guided next steps (no overpromising).

**Who it's for**: non-coders (say the problem → get it solved → receive artifacts + guidance) · developers (bug fixes / 0-to-1 delivery with an approval loop).

> 中文: [README.md](README.md)

> **⚠️ Breaking changes**: NeonForge is under active development (V1, pre-1.0) — tool interfaces, system-prompt semantics, confirmation-card flows, and storage formats (session/ledger/config) **may change in breaking ways** with no backward-compatibility guarantee. Rely on Releases and commit messages when upgrading; please open an Issue (with your version) if a breaking change bites you.

<video controls width="720" src="demo/neonforge-demo.mov" title="NeonForge core flow demo (recorded against the real API — first-run config → open project → two-turn conversation)">
  Your browser doesn't support the video tag — <a href="demo/neonforge-demo.mov">download the demo video</a>.
</video>

---

## How it works

```
Say the problem → Clarify the goal (candidate buttons / free input) → [Goal confirm card] → Capability check → Execution plan → [Plan confirm card] (reviewable: file list + assumptions + verification plan)
    → Produce (enforced: act, don't just promise) → Completion report (with verification evidence) → [Resolution confirm card] (evidence reconciliation) → Deliver artifacts + feedback
```

- **Confirmation cards are the progression gate**: structured confirm/reject (with reason) at goal / plan / resolution — until confirmed, the model stays at the confirmation point: no skipping, no wasted work
- **Step-by-step approval**: file writes and commands are approved individually (risk disclosed + pre-write snapshot, one-click rollback); "Allow and remember" reduces interruptions; high-risk commands are always confirmed individually
- **Host-enforced boundary**: the model can only write files in the approved plan (approve-files batch authorization); out-of-plan writes are rejected with the boundary stated
- **Problem = first-class citizen**: problem ledger + session snapshots (goal / decided / authorized / todo) + resume + re-run

## Highlights

1. **KV-cache preheating** — opening a project preheats the prompt prefix; first-token latency ~0.1s (measured: 275ms cold → 118ms on KV hit)
2. **Precise context** — real LSP (definition / references / type / diagnostics) + CodeRAG keyword search + `@mention` file injection — no token dumping
3. **Snapshot & rollback** — every write is snapshotted (`.nf-bak`) before applying; one-click revert per tool card; batch accept for delivery
4. **Trust-ladder authorization** — L1 observe → L2 suggest → L3 operate (per-item approval) → L4 delegate (revocable auto-approve for low-risk ops); fatigue protection (batch merge); stop/undo at any moment
5. **Session-level single PENDING** — confirm cards / approval cards share one "waiting for user decision" state machine — the user's decision is the only input to the next state
6. **Long conversations don't lose context** — automatic compaction (real summary + keep recent 20)
7. **Managed service lifecycle** — dedicated start/check/stop-server tools (auto port allocation, host port protection, process cleanup on exit)

## What the agent can do (tool surface)

| Tool                                                                                                              | Purpose                                                                                             |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| read / write / edit / bash                                                                                        | Core four (write/edit gated by step-by-step approval + approved plan; read-only bash auto-approved) |
| search + LSP (find_definition / find_references / get_type_info / get_diagnostics / get_imports / get_call_chain) | Locate / query / diagnose — zero-token deterministic context                                        |
| check-capability                                                                                                  | Capability detection (runtime / deps / toolchain) — environment snapshot injected into the model    |
| approve-files                                                                                                     | Batch authorization (1-N files, append semantics) — approved files auto-approved on write           |
| start-server / check-server / stop-server                                                                         | Dev server lifecycle (dynamic port allocation; host ports 5173/5175 reserved)                       |
| open                                                                                                              | Open a web page (default browser, http/https only)                                                  |

## Quick Start

> Requires a DeepSeek-compatible API key (pick one provider on first launch: DeepSeek official / Command Code / OpenCode Zen / OpenCode Go; models are DeepSeek V4 series).

- **Download**: not yet available — the current build is going through real-device acceptance. The open will be announced via [GitHub Releases](https://github.com/NinjaSln-labs/neonforge/releases) and the official landing page (Watch Releases to get notified)

```bash
cd apps/desktop
npm install                # dependencies (Electron mirror fallback below)
npm run dev                # renderer dev server only (:5173)
npm run dev:electron       # full app (dev mode, connects to :5173)
```

- First launch: choose a provider and paste your API Key (stored via OS-level `safeStorage`, never uploaded)
- **Open existing project** → describe the problem in chat → confirmation cards + step-by-step approval → receive the delivery
- **Start from scratch** → auto-creates a project skeleton → 0-to-1 delivery

### Build & Package

```bash
cd apps/desktop
npm run dist               # outputs to release/ (macOS: .dmg + .zip; win: .nsis; linux: AppImage — Electron mirror fallback below)
```

> **ExFAT/external volumes**: electron-builder produces a corrupted asar on ExFAT volumes (`chromium-pickle` offset error) — output to a local volume instead: `npm run build && npx electron-builder -c.directories.output=/tmp/nf-release`
>
> macOS unsigned builds require right-click → Open on first launch (Gatekeeper). Code signing/notarization is on the roadmap.

## Repository structure

```
neonforge/
├── apps/desktop/               # Electron desktop app (V1)
│   ├── src/domain/             # Domain layer (pure logic — Task aggregate / intent confirmation (decision points · progress guarantee) / stuck detection / timeline, L1-tested)
│   ├── src/main/               # Main process (Gateway / ToolRegistry / environment capability / timeline)
│   ├── src/renderer/           # React application layer (conversation / confirm cards / approval cards / tool cards)
│   ├── tests/                  # L1 unit + L3 interaction + L5 visual
│   └── e2e-*.mjs               # L4 real-API E2E (needs NF_TEST_KEY)
├── docs/product/               # Product design (D0-D9)
├── docs/domain/                # Domain design (A0-A9, A0 = implementation authority)
└── demo/                       # Demo video
```

## Architecture

**Stack**: Electron 43 + React 19 + TypeScript + Vite + esbuild + Monaco (artifact viewer) + Vitest + Playwright. DeepSeek-only gateway in V1 (params converge at `toDeepSeekParams` — V2 multi-model only touches the gateway).

**Domain architecture (stage-free, goal-driven)**:

```
Conversation BC (core) — goal state machine · confirmation points (goal/plan/resolution cards — system-triggered, model can only propose) · progress guarantee (force advancement ≠ force tool calls) · session-level single PENDING
Capability BC           — environment detection (source of truth) · capability views (derived) · Ledger feedback (self-learning)
Workspace BC            — project files · planned-files boundary (host-enforced) · authorization + task-level trust
Delivery BC             — delivery package (artifacts + acceptance + confirm-close) · DoD alignment · snapshot rollback
Session Timeline BC     — unified step log (observability — JSONL)
```

The domain layer is pure functions (no React dependency); L1 unit tests lock the 8-combination execution-policy enumeration and gate priority.

## Docs

| Doc                                            | Description                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `docs/product/00-product-design.md` (D0 v2.2)  | Product design authority (positioning / flows / components / metrics)                      |
| `docs/domain/00-domain-authority.md` (A0 v4.0) | Domain implementation authority (confirmation points / progress guarantee / host boundary) |
| `docs/product/`、`docs/domain/`                | Full index (D0-D9 / A0-A9)                                                                 |

## Testing

```bash
npx vitest run                            # L1 domain logic (977)
npx tsc -p tsconfig.json --noEmit         # L2 contracts (renderer + main)
npx playwright test --project=interaction # L3 component interaction (98 collected / 95 run + 3 skipped)
npx playwright test                       # L5 visual + L3 (local, manual)
NF_TEST_KEY=<key> node e2e-suite.mjs      # L4 real-API E2E (prereq: mkdir -p /tmp/nf-e2e-test)
```

CI (GitHub Actions): triggered only by `apps/desktop/**` changes; runs ESLint + Prettier + L1 + L2 + L3 (no L5). L4 needs repo Secret `NF_TEST_KEY` (manual trigger).

### Electron mirror (if download fails)

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node install.js
```

## Roadmap

> Tracked formally on GitHub [Issues](https://github.com/NinjaSln-labs/neonforge/issues?q=label%3Aroadmap) (label `roadmap` · Milestones: V1 stabilizing / V1.x experience & robustness / V2 directions)

**V1 (current — stabilizing)**

- Release assets: macOS `.dmg` packaging (`.zip` already usable) · Blog launch · Landing + waitlist · distribution channels & Product Hunt
- Real-usage feedback loop: closed (2026-12-03 S5 real-device acceptance PASS + 2026-12-14 overall acceptance PASS — the approval-card path and the new intent-confirmation interactions (goal / plan / resolution confirmation cards) have both been re-validated on real devices)

**V1.x (experience & robustness)**

> Refreshed 2026-12-15: #7 goal re-confirmation (ADR-006 + ADR-024 merged card), #8 `tool.blocked` guidance, #9 e2e simulator convergence detection, #10 test-infra cleanup — all completed and closed.

**V2 (planned directions — dependency-ordered)**

> Refreshed 2026-12-15: items #1–#6 below already landed (ADR-013 task snapshot across restarts / ADR-015 trust tiers / ADR-014 structured clarification (ask_user) / multi-provider gateway + plugin registry / ADR-018 ledger sync protocol / ADR-016 `gate.denied`) and moved to "Completed"; remaining directions:

1. **Compaction-summary baseline pinning**: summaries stay consistent across restarts (`docs/design/session-snapshot-v2-research.md` V2-1/V2-4) — task snapshots now persist the state machine, summary baseline drift remains
2. **Usage period settlement** (`usage.period_closed` — budget accumulates per calendar month but has no close action)
3. **Approval-ticket argument fingerprints** (guards against "approve A, run B" TOCTOU; ADR first)
4. **Desensitization scan gate** in commit hooks (turns the "no credentials in the repo" discipline into automation)
5. **Code signing & notarization** (macOS/Windows)

**V2 completed** (2026-11 batch, ADR-013/014/015/016/018): task state machine snapshot across restarts · trust tiers · structured clarification tooling · multi-provider gateway + plugin registry · problem-ledger sync · `gate.denied` mechanism events

## Known Limitations (V1)

- **Resume scope**: after restart, the conversation history, problem ledger (goal / authorized), the **approved file plan (D3 — approval facts survive restarts)** and the **task state machine snapshot (ADR-013 — confirmation flags / pending decision / execution progress / rejection memory survive restarts)** are restored; **only project-level auto-restore and crash recovery (Flow 8, deferred to V1.5) remain unbuilt** — you re-open the project manually after a restart; compaction-summary baseline consistency across restarts is V2 work
- **LSP ships with the app**: both dev and packaged builds bundle `typescript-language-server` + `typescript` (`build.extraResources` → `resources/lsp/server`, fixed 2026-11); it degrades only on abnormal user environments and never affects the chat / tools / delivery main flow
- macOS unsigned (see above); Windows/Linux packaging targets configured but not yet validated
- Single-instance lock is per-app-scope; watch for leftover test instances (see CI scripts)

## Contributing

1. Fork + feature branch (`feat/xxx` or `fix/xxx`)
2. Read `docs/domain/00-domain-authority.md` (A0 — implementation authority) and `docs/product/00-product-design.md` (D0) before changing behavior
3. Keep the quality chain green before PR: `npx vitest run` + `npx tsc -p tsconfig.json --noEmit` + relevant L3/L5
4. Safety conventions: keys never persisted or uploaded; writes are snapshotted first; IPC args validated

---

**License**: MIT (see [LICENSE](LICENSE)) · **Contact**: GitHub Issues
