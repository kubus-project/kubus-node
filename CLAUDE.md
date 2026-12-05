# CLAUDE.md
Checked against the code on 2026-12-04 (release 0.8.9 in progress).

## Repository role

**This repository is the runtime, not the public installation website.**

The software an operator installs and runs is package `@kubus/kubus-node`, binary `kubus-node`, and its Docker runtime and local GUI. The website explains the product and installation; it is a separate surface. Do not change runtime behaviour from a website task or website behaviour from a runtime task.

Public prose uses the product name `kubus Node` (lowercase `kubus`, capital `Node`, plain typography). Technical package, binary and repository names retain their exact spelling. Do not “correct” one form into another.

kubus Node is a local runtime and public archive node for art.kubus: it stores and serves canonical public cultural records, runs spatial (Gaussian) reconstruction on compatible NVIDIA/CUDA hardware or requests it from a selected provider, and connects owned nodes over WebRTC/TURN. Licence: `AGPL-3.0-only`; branding is reserved in `TRADEMARKS.md`.

## Cross-surface source guidance

For spatial delivery or cross-surface product work, consult the current product roadmap, agent orchestration guidance and spatial-delivery roadmap supplied for the task. This runtime supports capture, reconstruction and manifests; preview generation, streamed or paged runtime LOD, and capacity-aware replication are future work gated by field evidence. Do not confuse the archive PLY with normal viewer delivery or this runtime with the public installation website.

## Source-of-truth precedence

1. The explicit, current user instruction.
2. The shared rules in `AGENTS.md` and this file.
3. Repository documents under **Required reading**.
4. Current tested source behaviour (`src/`, `tests/`).
5. Historical PR descriptions, release notes and changelogs.

Generated output (`dist/`, packaged releases and generated version data) is never the source of truth.

## Shared agent rules

- The runtime package and binary are `@kubus/kubus-node` and `kubus-node`. Use `kubus Node` for the styled product name in running text; keep the product and technical identifiers in their documented forms.
- kubus Node is a local runtime and public archive node. It stores and serves canonical public cultural records, runs spatial reconstruction locally on compatible hardware or through a selected provider, and connects owned nodes over WebRTC/TURN. The source license is `AGPL-3.0-only`; product marks are reserved independently of that license.
- For cross-surface product or spatial work, consult the current product roadmap, agent orchestration guidance and spatial-delivery roadmap provided for the task. Preserve the difference between implemented and planned capabilities; do not confuse the archive PLY with normal viewer delivery or this runtime with the public installation website.
- Website copy and website visitor analytics belong to the website. Runtime processing and operator telemetry stay local and never become website analytics or fleet counts.
- Runtime analytics in `src/analytics/analyticsStore.ts` stay on the operator's machine. Do not send them to website analytics or a central collector without an explicit architecture decision.
- Participation traffic is not analytics. Keep it to the documented aggregate health and byte/count data in `docs/PRIVACY.md`; never send raw frames, poses, filenames, local paths, payload keys or decrypted provider content.
- Processing or sync does not publish. Only an explicit, authorized publication creates canonical public state.
- The GUI is local/private by default. When bound beyond loopback it requires `NODE_GUI_TOKEN`; never expose Kubo RPC on port 5001. Treat `NODE_GUI_TOKEN`, `KUBUS_OPERATOR_TOKEN` and identity files as secrets; never log or document their values.
- Production API traffic uses `https://api.kubus.site`. Do not add a second production API host or client-side failover to code, configuration or docs.
- Keep these public instruction files free of private server names or addresses, SSH hostnames, workstation paths, private-repository details, backup or secrets locations, and personal names or email addresses. Never publish a public DNS name for the local GUI.
- Work on a branch; never push directly to `master`. Preserve unrelated work and never reset or clean over another person's changes. No merge without explicit user authorization.
- Releases are tag-driven and immutable; never retag.
- The package engines are Node `>=20.19.0` and npm `>=10.0.0`. CI and release validation use Node 22.15.0; only the npm publishing job pins npm 11.19.1. Do not describe that publishing-job pin as a repository-wide npm pin.

## Agent start checklist

Before editing:

1. Read this file fully, then `AGENTS.md`.
2. Read every document in **Required reading** that touches the task.
3. Run `git status`; preserve uncommitted work.
4. Confirm branch and `HEAD`; inspect `git log --oneline -15` when history matters.
5. Never use `git reset --hard` or `git clean -fd` to discard work.
6. Classify the task: CLI/installer, GUI, local API, participation/archive, spatial processing, transport, release or docs.
7. Check whether a change alters a released contract (CLI flags, local API, environment variables, Compose or release assets); update release notes when required.
8. Keep website and runtime changes on their own surfaces.

## Non-negotiable rules

- **Local runtime analytics stay local.** `src/analytics/analyticsStore.ts` keeps bounded, hourly-bucketed counters on the operator's own disk; nothing in it is ever sent anywhere. Do not send it to central website analytics or any collector without an explicit architecture decision.
- **Website analytics are a different system.** Website visitor analytics describe people reading the website; they are not runtime telemetry and never include runtime identity. Do not add runtime data to them.
- **Participation traffic is not analytics.** Participation messages carry only the documented aggregate byte/count and health information (`docs/PRIVACY.md`). Keep them free of raw frames, poses, filenames, local paths, payload keys and decrypted provider content.
- **PROCESS ≠ PUBLISH. SYNC ≠ PUBLISH.** Only explicit authorized publication creates canonical public state.
- **The GUI is local/private by default.** Beyond loopback it requires `NODE_GUI_TOKEN`; never expose Kubo RPC on port 5001. Never publish a public DNS name for the local GUI.
- **Secrets** (`NODE_GUI_TOKEN`, `KUBUS_OPERATOR_TOKEN`, identity files) are never logged, committed or echoed into docs.
- Production API traffic uses `https://api.kubus.site`. `KUBUS_API_BASE_URL` configures the client; do not add another production API host or client-side failover to code, configuration or docs.
- **No merge** of any PR without explicit user authorization.
- Public instruction files must not disclose private deployment details, server names or addresses, SSH hostnames, workstation paths, backup or secrets locations, or personal names or email addresses.

## Naming and branding

- Prose: `kubus Node`, `kubus` and `art.kubus`; preserve this case in sentences and headings. Ordinary mentions remain plain.
- Identifiers exactly: `kubus-node`, `@kubus/kubus-node`, `NODE_GUI_TOKEN`, `KUBUS_OPERATOR_TOKEN`, `KubusNodeSetup.ps1` and class names in code.
- Natural acronyms stay uppercase: API, GPU, IPFS and CID.

## Design / architecture

Responsibilities as implemented:

| Responsibility | Where |
| --- | --- |
| Launcher / installer | `installer/windows/` (`KubusNodeSetup.ps1`, `KubusNode.iss`, `Start-KubusNodeSetup.cmd`), `src/installer/`, `src/cli/commands.ts` (`kubus-node setup`, `doctor`, `status`, `gui`) |
| Setup and pairing | `src/setup/`, `src/gui/setupServer.ts`: account-authorized setup (sign in to the product website and approve), no manual operator token in normal setup |
| Local GUI and its token | `src/gui/` (`guiServer.ts`, `guiAuth.ts`, `guiSession.ts`), port 8787, `NODE_GUI_TOKEN` when not loopback |
| Local API | `src/localApi/` (`/local/v1`), `docs/LOCAL_API.md` |
| Runtime and Docker | `src/runtime/`, `docker-compose.yml`, `docker-compose.release.template.yml`; release installs are digest-pinned |
| Archive participation | `src/participation/`, `src/ipfs/`, `src/scheduler/`: verified replication gates useful compute (`docs/PARTICIPATION.md`) |
| Processing | `src/spatial/`, `src/compute/`, `src/jobs/`, `spatial-worker/` (local NVIDIA/CUDA, or a selected remote provider) |
| Publication | explicit, authorized handoff to the backend (`src/backend/`); unpublished output is non-canonical |
| Transport | `src/webrtc/` (WebRTC/TURN), `docs/REMOTE_TRANSPORT.md` |
| Local analytics | `src/analytics/analyticsStore.ts` (local only) |

The backend decides what is canonical; kubus Node stores, processes, retrieves and serves (`docs/architecture.md`).

## Content and localization

Operator-facing docs are English. Website-owned copy and its EN/SL localization live on the public website surface, not in this runtime repository.

## Analytics and privacy

See **Non-negotiable rules** and `docs/PRIVACY.md`. Runtime analytics remain local. Website visitor analytics describe website readers and must never carry runtime identity or operator telemetry. Participation metadata remains aggregate and excludes raw frames, poses, filenames, local paths, payload keys and decrypted provider content.

## SEO expectations

SEO is not applicable to the runtime. The README is shown on GitHub and npm; keep its brand casing and claims accurate.

## Generated vs authored files

Generated: `dist/`, release packages (`npm run build:release-package`, `npm run build:npm-package`), and `version.json` via `npm run sync:version`. Authored: `src/`, `tests/`, `installer/`, `spatial-worker/` and `docs/`.

## Testing

`npm run lint`, `npm run typecheck` and `npm test` are the routine checks. Run `bash scripts/test_worker_python.sh` for worker Python suites (face masking and intake) in the worker image. Run `npm run build` for a build check and `npm run smoke` when a change touches runtime startup.

CI: `.github/workflows/pr-validation.yml`; releases: `.github/workflows/release.yml` and `.github/workflows/node-package.yml` (`docs/RELEASES.md`). The Windows GUI handoff test is known to be flaky; rerun it before concluding a regression.

## Visual QA

For GUI changes, render the local GUI (`kubus-node gui`) at desktop and narrow widths and check setup, status and spatial views.

## Production / deployment cautions

Releases are tag-driven and immutable; never retag. See `docs/RELEASES.md`. Follow the published operator guide for machine-specific installation and state handling. Do not add machine-specific deployment or backup locations to these public instructions.

## Git rules

- Branch per change; never push to `master` directly. Preserve unrelated work.
- Use coherent, scoped commits; never “misc”.
- Never use plain `git push --force`; use `--force-with-lease` only when unavoidable.
- No merge without explicit user authorization.

## Forbidden changes / anti-patterns

- Sending local runtime analytics outside the documented participation and publication contracts.
- Adding node identity, wallets, peer IDs or paths to anything that leaves the machine outside the documented participation and publication contracts.
- Claiming the backend is gone, claiming full decentralization, or making network claims that are not measured.
- Incorrect brand case (`Kubus Node`, `kubus node`, `KUBUS NODE`); use `kubus Node`.

## Agent end checklist

- [ ] `git diff --check` is clean.
- [ ] Relevant lint, typecheck, test, build and worker checks are green.
- [ ] Released contracts are unchanged or release notes are updated.
- [ ] Local analytics remain local; no new outbound data is added.
- [ ] Product name follows its approved prose case and plain typography; identifiers remain exact.
- [ ] Local `HEAD` matches the intended remote branch.
- [ ] PR description is current; no merge occurs without explicit authorization.

## Required reading

- `README.md`
- `docs/architecture.md`, `docs/node-runtime-guide.md`
- `docs/operator-guide.md`, `docs/LOCAL_API.md`, `docs/api-contract.md`
- `docs/PRIVACY.md`, `docs/security.md`
- `docs/PARTICIPATION.md`, `docs/SPATIAL.md`, `docs/REMOTE_TRANSPORT.md`
- `docs/RELEASES.md`, `docs/licensing.md`, `TRADEMARKS.md`

## Official wordmark convention

Official wordmarks are art.***kubus***, ***kubus*** and ***kubus*** Node: only `kubus` is bold italic; `art.` and capitalized `Node` are regular upright. Apply this beside the existing graphical logo in headers and explicitly designed brand compositions. Running text stays plain (`art.kubus`, `kubus`, `kubus Node`); technical identifiers retain exact spelling. Future frontend, redesign and branding work must preserve the canonical wordmark specification in `TRADEMARKS.md`, including genuine font faces, responsive alignment and one combined accessible name.

## Change control

Preserve unrelated work and respect task file ownership; workers do not merge or deploy, and neither action occurs without explicit user authorization.

## Keeping this file true

A change that makes this file wrong (a host, endpoint, environment variable name, deploy step, command, toolchain version, branch rule or design rule) updates it in the same pull request. At each release, read this file against the code once and renew the date above.
