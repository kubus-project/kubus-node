# Third-party software

kubus-node is licensed under AGPL-3.0-only (see [`../LICENSE`](../LICENSE)). The third-party components listed below retain their respective licenses. Nothing in this document relicenses those components.

Key spatial and storage components in the 0.8 alpha line are:

| Component | Pinned version | License / source |
|---|---:|---|
| Kubo | 0.43.0 | MIT and Apache-2.0 dependencies; `ipfs/kubo` |
| Nerfstudio | 1.1.5 | Apache-2.0; `nerfstudio-project/nerfstudio` |
| gsplat | 1.4.0 | Apache-2.0; `nerfstudio-project/gsplat`; version required by Nerfstudio 1.1.5 |
| YuNet face detector (weights) | `face_detection_yunet_2023mar.onnx`, SHA-256 `8f2383e4...2552fa4`, OpenCV Zoo `48b10fa5` | MIT, copyright 2020 Shiqi Yu (`spatial-worker/models/LICENSE.yunet`); the network was trained with `ShiqiYu/libfacedetection.train`, BSD-3-Clause (`spatial-worker/models/LICENSE.libfacedetection.train`). Run through OpenCV (Apache-2.0, already part of the Nerfstudio image). Both licenses permit redistribution inside an AGPL-3.0-only project with the notices kept. |
| undici (HTTP client with long header timeouts for the worker request) | 6.21.2 | MIT; `nodejs/undici` |
| FastAPI | 0.141.1 | MIT; `fastapi/fastapi` |
| Uvicorn | 0.52.1 | BSD-3-Clause; `encode/uvicorn` |
| Node.js base image | 22 Alpine | Node.js MIT plus Alpine package licenses |

The Flutter spatial viewer is shipped by the art.kubus application, not this package. Its pinned browser renderer dependencies and notices are maintained in that repository.

Container SBOMs generated for each release are the authoritative package inventory for that exact image. This summary is not a relicensing of any component.

## Operator-provisioned model weights

Nerfstudio uses TorchMetrics LPIPS with the upstream Torchvision `AlexNet_Weights.IMAGENET1K_V1` checkpoint (`alexnet-owt-7be5be79.pth`). The offline worker guide has the [official download and full checksum](operator-guide.md#prepare-a-worker-for-offline-reconstruction). Operators obtain the checkpoint directly from PyTorch. The repository and release packages do not distribute it. Torchvision documents that [pretrained models may have terms tied to their training datasets](https://docs.pytorch.org/vision/stable/models.html#general-information-on-pre-trained-weights). Review applicable terms for the intended use.
