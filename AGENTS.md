# AGENTS.md
Checked against the code on 2026-12-04 (release 0.8.9 in progress).

This public repository contains the `kubus-node` runtime, not its public installation website. `CLAUDE.md` is the detailed playbook; this short companion gives the rules every agent needs.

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

## Source map and verification

- CLI and installation: `src/cli/commands.ts`, `src/installer/` and `installer/windows/`.
- Local GUI and API: `src/gui/` and `src/localApi/`; the local API contract is `/local/v1` in `docs/LOCAL_API.md`.
- Runtime, participation and processing: `src/runtime/`, `src/participation/`, `src/ipfs/`, `src/spatial/`, `src/compute/`, `src/jobs/` and `spatial-worker/`.
- Publication is an explicit handoff through `src/backend/`; transport lives in `src/webrtc/`. The backend decides what is canonical.
- Generated output includes `dist/`, release packages and `version.json`. Update source and use the owning script instead of hand-editing generated files.
- Verify relevant changes with `npm run lint`, `npm run typecheck`, `npm test`, `bash scripts/test_worker_python.sh` (worker Python suites, in the worker image), and `npm run build`. Use `npm run smoke` for runtime-startup changes.
- CI is `.github/workflows/pr-validation.yml`; release workflows are `.github/workflows/release.yml` and `.github/workflows/node-package.yml`. The Windows GUI handoff test is known to be flaky; rerun it before concluding a regression.

## Change control

Preserve unrelated work and respect task file ownership; workers do not merge or deploy, and neither action occurs without explicit user authorization.

## Keeping this file true

A change that makes this file wrong (a host, endpoint, environment variable name, deploy step, command, toolchain version, branch rule or design rule) updates it in the same pull request. At each release, read this file against the code once and renew the date above.
