---
title: "K8s Batch GPU Scheduling: Kueue, DRA Dynamic Allocation & Topology Awareness"
slug: k8s-batch-scheduling-kueue-dra-gpu-topology
date: 2026-12-29
tag: GPU Scheduling
tagClass: tag-blue
category: Cloud Native
series: container-k8s
seriesOrder: 15
description: "Evolve past integer Device Plugins with Kubernetes 1.34+ GA DRA (resource.k8s.io/v1) and Kueue (kueue.x-k8s.io/v1beta1): gang scheduling, TAS topology placement, and cohort quota borrowing."
updated: 2026-12-29
---

## 1. Why Default `kube-scheduler` Deadlocks Distributed GPU Training

Stock Kubernetes scheduling optimizes for **single stateless pods**, creating three severe failures on multi-node LLM training clusters:
1. **Partial allocation deadlock (no gang scheduling)**: two `4-Pod × 8-GPU` jobs contend for `6` nodes, each grabs `3`, and **all 48 GPUs sit idle forever** waiting for peers.
2. **Opaque `nvidia.com/gpu: 8` integers**: legacy Device Plugins cannot express NVLink/NVSwitch domain affinity, NUMA-aligned NICs, or structured device attributes.
3. **No multi-tenant borrowing or fair preemption**: idle team quotas stay stranded while neighboring queues starve.

```mermaid
flowchart TB
    A["Submit PyTorchJob / JobSet (suspend=true)"] --> B["Kueue Control Plane (LocalQueue -> ClusterQueue)"]
    B --> C{"Quota Available or Cohort Borrowable?"}
    C -->|"No"| D["Queue Suspended (Zero Deadlocked GPUs)"]
    C -->|"Yes + TAS Topology Match"| E["Admit Job (Clear suspend)"]
    E --> F["Kubernetes DRA (resource.k8s.io/v1)"]
    F --> G["Match DeviceClass / ResourceSlice (NVLink + NIC)"]
    G --> H["Bind Whole Group onto Optimal Topology Pool"]
```

## 2. Kueue: Job Admission, Cohort Borrowing & Topology-Aware Scheduling

Rather than replacing `kube-scheduler`, **Kueue (`kueue.x-k8s.io/v1beta1`)** runs as a lightweight **job-level admission controller**, holding workloads `suspend: true` until complete quota and topology fit are verified:

- **`ResourceFlavor`**: abstracts hardware tiers (`h100-sxm-80g`, `l40s-48g`).
- **`ClusterQueue` + `Cohort`**: sets `nominalQuota`, `borrowingLimit`, and fair preemption rules across teams.
- **`LocalQueue`**: namespace-scoped team endpoint for RBAC isolation.
- **`TopologyAwareScheduling` (TAS)**: encodes rack/leaf/spine hierarchy so whole `JobSet` groups land inside minimal network hops.

```yaml
apiVersion: kueue.x-k8s.io/v1beta1
kind: ClusterQueue
metadata:
  name: llm-training-cq
spec:
  namespaceSelector: {}
  cohort: gpu-shared-cohort
  resourceGroups:
    - coveredResources: ["cpu", "memory", "nvidia.com/gpu"]
      flavors:
        - name: h100-sxm
          resources:
            - name: "cpu"
              nominalQuota: 512
            - name: "memory"
              nominalQuota: 4Ti
            - name: "nvidia.com/gpu"
              nominalQuota: 64
              borrowingLimit: 32
  preemption:
    reclaimWithinCohort: LowerPriority
    withinClusterQueue: LowerPriority
---
apiVersion: kueue.x-k8s.io/v1beta1
kind: LocalQueue
metadata:
  name: team-posttrain-lq
  namespace: posttrain
spec:
  clusterQueue: llm-training-cq
```

For **DRA-backed GPUs**, map `ResourceClaimTemplate` specs inside Kueue via `deviceClassMappings` instead of relying purely on opaque extended resource integers.

## 3. DRA (`resource.k8s.io/v1`): GA in Kubernetes 1.34+

Dynamic Resource Allocation (**GA in K8s 1.34+**) brings PVC-style declarative modeling to GPUs and high-speed fabrics:

| DRA Object | Storage Analogy | Role |
|------------|-----------------|------|
| **`DeviceClass`** | `StorageClass` | Admin-defined hardware class with CEL selectors |
| **`ResourceSlice`** | Node disk inventory | Driver-published GPU model, VRAM, NVLink/PCIe topology attributes |
| **`ResourceClaimTemplate`** | `VolumeClaimTemplate` | Workload request for `count` devices plus `constraints` |
| **`ResourceClaim`** | `PVC` | Bound allocation shared safely across containers or pinned to one Pod |

### Requesting 8 GPUs Inside One NVLink Domain

```yaml
apiVersion: resource.k8s.io/v1
kind: ResourceClaimTemplate
metadata:
  name: h100-nvlink-8gpu
  namespace: posttrain
spec:
  spec:
    devices:
      requests:
        - name: gpus
          exactly:
            deviceClassName: gpu.nvidia.com
            count: 8
            selectors:
              - cel:
                  expression: "device.attributes['gpu.nvidia.com'].productName == 'NVIDIA H100 80GB HBM3'"
      constraints:
        - requests: ["gpus"]
          matchAttribute: "gpu.nvidia.com/nvlinkDomain"
```

Because `matchAttribute: "gpu.nvidia.com/nvlinkDomain"` is enforced atomically, Kubernetes refuses to assemble a fragmented 8-GPU job straddling slow cross-domain links.

## 4. Production Integration Checklist

1. **Avoid overlapping schedulers**: never mix uncoordinated `Kueue`, `Volcano`, and aggressive node consolidation on the same GPU pool (pair long jobs with [Fault-Tolerant Async Checkpointing](/en/articles/fault-tolerant-llm-training-async-checkpoint-nccl-sdc/)).
2. **Coordinate node health & spare pools**: combine `JobSet` failure restarts with [K8s GPU Operator Scheduling](/en/articles/k8s-gpu-operator-ai-inference-scheduling/) taints so bad NICs/GPUs drain automatically.
3. **Protect live inference SLAs**: pin online serving ([K8s AI Inference Gateway & LWS](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)) to high non-preemptible `PriorityClass` tiers while letting batch training soak up borrowable slack.

---

## Frequently Asked Questions (FAQ)

### Q1: With Kueue deployed, do you still need Volcano?
Not necessarily. For standard `Job`, `JobSet`, and `PyTorchJob` queueing, cohort borrowing, preemption, and topology-aware placement, Kueue works cleanly atop native `kube-scheduler` with minimal lock-in. Only keep Volcano if you depend deeply on custom pod-level scheduler plugins—never manage the same GPU pool with both.

### Q2: Why does DRA beat legacy `nvidia.com/gpu` Device Plugins?
Legacy plugins expose only an opaque integer count. DRA (`resource.k8s.io/v1`, GA in K8s `1.34+`) advertises structured attributes via `ResourceSlice`, enforces CEL filters and `matchAttribute` topology constraints, and enables safe device sharing.

### Q3: Does Cluster Autoscaler scale up nodes while a Kueue job stays `suspend=true`?
No—suspended jobs emit no pending Pods. Integrate Kueue's `ProvisioningRequestConfig` with Cluster Autoscaler `ProvisioningRequest` so capacity scales atomically as a complete node group before admission.

### Q4: What happens when a lending team submits a high-priority job during cohort borrowing?
With `reclaimWithinCohort: LowerPriority` (or `Any`), Kueue gracefully evicts lower-priority borrowing jobs back to the queue (triggering checkpoint saves) and returns the intact quota to the owner.
