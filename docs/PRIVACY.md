# Spatial privacy

## Local processing

The source capture stays on hardware controlled by the operator. The paired app transfers it to the local Node, which stores it below the private data root and sends it only to the private worker. The GUI does not preview source pixels. Neither raw frames nor unpublished results enter the network-managed public pin set.

## Network processing

The Node runs blur-all face masking before it packs a prepared dataset for a provider. Raw photos, video and posed-frame captures are refused by the private payload transport; only a prepared dataset with a clean masking record and no unknown source files is encrypted before entering IPFS. The selected provider receives the sealed data key and temporarily decrypts that blurred prepared dataset into an isolated working directory, so the provider can see its pixels during processing. The detector can miss a face; review can report a suspected miss but cannot restore pixels. The backend sees job metadata and encrypted CIDs but not the plaintext key. For maximum privacy, process locally.

The local remediation candidate journals new provider attempts before download/decryption. It waits for preparation and acknowledged worker quiescence before removing readable source and job directories after terminal processing. Failures remain recorded for retry; legacy directories without ownership evidence require a reviewed migration. Encrypted-input pin release is tracked separately and remains pending reference-aware reconciliation; plaintext cleanup does not establish that a shared pin may be released. Filesystem, Kubo blockstore, crash dump, backup, malicious-provider and hardware-forensics retention are outside a cryptographic deletion guarantee. Operators should encrypt disks, exclude private job directories from backups, restrict administrators and monitor cleanup failures.

Unpublished result CIDs are unlisted, non-canonical and absent from the network-managed public pin set. Because the current alpha stores processed output in ordinary Kubo, they are not cryptographically private from a party who learns the CID. Canonical submission requires technical account authority. That authority does not prove copyright ownership or the separate permissions needed to create, publish or replicate a protected representation; the publication rights-clearance control is a separate remediation gate. Temporary encrypted input CIDs are registered as private compute roles and are rejected by public publication.

## Data-location guarantees

| Data | Filesystem | Kubo/IPFS | Backend/telemetry | Public registry and pin set |
| --- | --- | --- | --- | --- |
| Raw RGB/depth frames, camera poses and intrinsics | Private capture directory on the requester's Node | Never added as plaintext | Never sent as capture content; only bounded job metadata is sent | Never |
| Network input | Blur-all prepared dataset only; raw captures are refused | AES-256-GCM ciphertext only, temporary | CID, size, hashes and sealed key envelope; no plaintext key | Permanently ineligible |
| Provider plaintext | Blurred prepared dataset in an isolated job directory while processing | Never added as plaintext | Never sent as plaintext by the Node | Never |
| Unpublished processed variants | Worker/output directories until imported | Ordinary Kubo, pinned and unlisted | Private-output CID evidence for compute verification | Not canonical and not in the public pin set until authorised publication |
| Published spatial archive | Optional local caches | Canonical preview/mobile/archive variants | Canonical object/version metadata | Public, canonical and replicated |

Diagnostics and heartbeat metadata contain aggregate byte/count and health information only. They exclude raw frames, depth, camera poses, intrinsics, filenames, local capture paths, payload keys and decrypted provider content.
