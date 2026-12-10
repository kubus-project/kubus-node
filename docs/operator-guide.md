# Operator Guide

For a normal Windows installation, extract `kubus-node-windows-vX.Y.Z.zip` and
open `Start-KubusNodeSetup.cmd`. It pulls the immutable images recorded in the
shipped `docker-compose.release.yml`, opens the loopback-only setup page, and
never builds from source or needs a checkout. No `.env` editing is required.
The setup page writes `config.env` beside `LOCAL_STATE_PATH` with restrictive
permissions, creates a random GUI token, and restarts the container into the
ordinary GUI. When LAN pairing is enabled, the installer detects the host LAN
address and recreates the port binding; users do not enter a manual LAN URL.
Docker volumes and this configuration are retained by default when stopping the
Node.

The setup browser receives an HttpOnly session after configuration is saved.
Opening the Windows launcher again uses the stored GUI credential to request a
single-use handoff (60-second lifetime), then opens the dashboard without asking
for a token. The persistent credential never enters a URL or browser storage.
Browser sessions last 12 hours and survive Node restarts; rotating the GUI
credential invalidates them. Expired sessions can be reopened from the Start
menu. Manually entering a GUI token remains an advanced operator recovery path.
The loopback progress server rejects foreign Host/Origin and cross-site requests.
The handoff endpoint requires the configured GUI bearer credential; browser
exchange requires same-origin JSON, and cookie-authenticated mutations enforce
Origin. None of this authorizes the phone's separate paired-device API.

For managed/headless deployments, install Node.js 20+ and Docker. In art.kubus, sign in with the operator wallet and open Settings > Wallet > Availability Node. Create a scoped operator token, copy it once, and paste it into `.env` as `KUBUS_OPERATOR_TOKEN`.

Configure every required value in `.env.example`, then run:

```sh
npm ci
npm run build
```

Start locally:

```sh
npm run start
```

For development without a build:

```sh
npm run dev
```

Start with Docker:

```sh
docker compose up --build
```

Start the current NVIDIA/CUDA spatial worker profile:

```sh
docker compose --profile spatial up --build
```

The worker has no published host port. NVIDIA Container Toolkit and a compatible NVIDIA driver are required; CPU reconstruction is not supported. Remote GPU sharing is optional and can be enabled or paused from the paired art.kubus dashboard. Archive participation is always required. Environment defaults and hard bounds are documented in `.env.example`.

Kubo may migrate an existing `/data/ipfs` repository on first start after an image upgrade. A migration from fs-repo 16 to 18 is expected for Kubo 0.41.0 when it completes successfully. The compose stack disables Kubo anonymous telemetry with `IPFS_TELEMETRY=off`. Kubo RPC and Kubo WebUI on port `5001` are intentionally not published to the host.

If Kubo logs a QUIC UDP receive-buffer warning, the node can still run. Operators who expose public swarm UDP traffic can improve QUIC performance by raising host UDP buffer limits before starting Docker:

```sh
sudo sysctl -w net.core.rmem_max=7500000 net.core.wmem_max=7500000
```

Check state:

```sh
npm run status
npm run doctor
npm run gui
```

Maintenance commands:

```sh
npm run status
npm run doctor
npm run smoke
npm run dev -- register
npm run dev -- sync
npm run dev -- pin
npm run dev -- heartbeat
npm run dev -- rewards
```

Backups:

- Back up the Docker volume `kubo-data`.
- Back up `LOCAL_STATE_PATH` or the `node-state` volume.
- Do not delete either volume unless you intend to reset local IPFS and node identity state. Removing `node-state` clears the generated node key and registration identity; removing `kubo-data` resets the Kubo repository.

Reset local node state by stopping the agent and deleting the local state file. This generates a new node key unless `KUBUS_NODE_KEY` is configured.

The agent container runs as the non-root `node` user. If a reused `node-state` volume is owned by root, fix the ownership with the troubleshooting recovery command and restart the stack.

Rotate token by creating a new scoped operator token in art.kubus, stopping the agent, replacing `KUBUS_OPERATOR_TOKEN`, and restarting. Revoke the old token after the new node status is healthy. Do not change the operator wallet unless registering a new operator identity.

Expected resources depend on the public pin set size. `MAX_PINNED_CIDS` caps all canonical public CIDs mirrored by the node, including manifest and record CIDs that are not rewardable. `CID_CLASS_FILTERS` narrows classed pin-set records and reward commitments, but records without a class are still pinned so canonical public metadata is not accidentally excluded. Start with `MAX_PINNED_CIDS=100`, keep Kubo storage monitored, and raise slowly.

`MAX_PINNED_BYTES` must meet the backend policy's `minimumContributionCapacityBytes`; setting it to a token value does not unlock compute. When the current archive is smaller than committed capacity, the node contributes every eligible available byte and remains policy-compliant. `KUBUS_SKIP_PINNING=true` is rejected as participation in production.

## Prepare a worker for offline reconstruction

The pinned Nerfstudio Splatfacto model initializes TorchMetrics LPIPS at training startup. LPIPS needs the Torchvision AlexNet ImageNet-1K V1 checkpoint even when the capture and worker image are already local. If the checkpoint cache is empty and the worker cannot reach PyTorch, training fails during startup.

On a connected machine, download the official checkpoint and verify its full SHA-256. Run these commands in the directory containing the release Compose file, or copy the verified file into that directory on the offline Docker host and verify it again there.

```sh
curl --fail --location --output alexnet-owt-7be5be79.pth \
  https://download.pytorch.org/models/alexnet-owt-7be5be79.pth
printf '%s\n' '7be5be791159472b1fbf3c69796f7cb30dca7ad8466c2df70058c37116cdee02  alexnet-owt-7be5be79.pth' | sha256sum --check
```

In PowerShell, use `curl.exe` with the same arguments on one line and check the file with:

```powershell
if ((Get-FileHash -Algorithm SHA256 -LiteralPath 'alexnet-owt-7be5be79.pth').Hash -ne
    '7be5be791159472b1fbf3c69796f7cb30dca7ad8466c2df70058c37116cdee02') {
    throw 'AlexNet checkpoint checksum mismatch'
}
```

Proceed only after a successful checksum. Save the following as `compose.spatial-offline.yml` alongside the Compose file. This override gives the worker a read-only checkpoint and reserves an NVIDIA GPU for the release spatial profile.

```yaml
services:
  kubus-spatial-worker:
    environment:
      TORCH_HOME: /opt/kubus/torch
    volumes:
      - type: bind
        source: ./alexnet-owt-7be5be79.pth
        target: /opt/kubus/torch/hub/checkpoints/alexnet-owt-7be5be79.pth
        read_only: true
        bind:
          create_host_path: false
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: 1
              capabilities: [gpu]
```

Preload the images on the target Docker host while it still has access to the registries:

```sh
docker compose -f docker-compose.release.yml --profile spatial pull
```

After going offline, start the release using both files:

```sh
docker compose -f docker-compose.release.yml -f compose.spatial-offline.yml --profile spatial up -d --pull never
```

Keep the same Compose files on subsequent manual starts. The override provisions the training dependency. Network access for the Node's pairing, sync or managed compute remains governed by the normal deployment configuration. See the [third-party notice](THIRD_PARTY_LICENSES.md#operator-provisioned-model-weights) for the checkpoint's provenance.

## Local GUI

The local GUI is optional and operator-facing. Enable it in `.env`:

```sh
NODE_GUI_ENABLED=true
NODE_GUI_HOST=0.0.0.0
NODE_GUI_PORT=8787
NODE_GUI_TOKEN=change-this-local-gui-password
NODE_GUI_ALLOW_REMOTE=false
NODE_GUI_DISPLAY_URL=http://my.node.kubus.site:8787/gui
```

Open `http://my.node.kubus.site:8787/gui` after adding a hosts-file alias. The fallback URL is `http://127.0.0.1:8787/gui`.

Linux/macOS:

```sh
sudo sh -c 'echo "127.0.0.1 my.node.kubus.site" >> /etc/hosts'
```

Windows PowerShell as Administrator:

```powershell
Add-Content -Path "$env:SystemRoot\System32\drivers\etc\hosts" -Value "`n127.0.0.1 my.node.kubus.site"
```

For Docker, the GUI must bind to `0.0.0.0:8787` inside the container so Docker can publish the port. The host port is still loopback-bound as `127.0.0.1:8787:8787`, so it remains local-only. Because the container bind is broad, `NODE_GUI_TOKEN` is required whenever the GUI is enabled with this Docker configuration. Tailscale or a reverse proxy is an advanced setup and must still require a GUI token.

The GUI sections are Overview, Archive, Spatial, Compute, Contribution, Devices, Diagnostics, and Settings. Archive carries the safe maintenance actions — check for new records (sync public pin set), store missing records (reconcile pins), and report availability (heartbeat). Diagnostics runs the node checks and holds the log viewer. Devices manages pairing with the art.kubus app.

Spatial processing is available only to kubus nodes participating in the public archive. A fresh node shows **Joining network** while it synchronises and verifies real archive replicas. An accepted heartbeat alone does not unlock processing; the scheduler must complete a successful public-pin reconciliation first. Only a node that was previously verified may use the temporary degraded grace state.

A node that has never been configured opens a short guided setup instead of the dashboard; it reports the real state of each prerequisite and can be skipped at any point.

The GUI cannot spend funds and never shows `KUBUS_OPERATOR_TOKEN`, Authorization headers, private keys, seed phrases, or raw backend credentials. Technical identifiers such as peer IDs and CIDs are truncated for display and copyable in full. This kubus node GUI is not the Kubo WebUI; Kubo WebUI/RPC on `5001` stays private.

The GUI loads no fonts, scripts, styles or icons from the internet, so it renders correctly on a node with no outbound connectivity. The pairing QR is generated on the node itself.

To review the interface without a live node, `npx tsx scripts/previewGui.ts [healthy|locked|unconfigured]` serves it against fixtures.
