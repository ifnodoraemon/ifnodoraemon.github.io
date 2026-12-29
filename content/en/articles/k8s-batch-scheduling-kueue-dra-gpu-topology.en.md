---
title: "K8s GPU Batch Scheduling: Stop Deadlocks with Kueue & Ditch Opaque GPU Integers with DRA"
slug: k8s-batch-scheduling-kueue-dra-gpu-topology
date: 2026-12-29
tag: GPU Scheduling
tagClass: tag-blue
category: Cloud Native
series: container-k8s
seriesOrder: 15
description: "Six 8-GPU nodes left, two 4-node training jobs arrive, default kube-scheduler hands each 3 nodes—48 H100s sit idle all night. Fix it with Kueue gang admission and Kubernetes 1.34+ GA DRA."
updated: 2026-12-29
---

## 48 H100s Doing Nothing All Night

Picture this classic Friday-night cluster failure.

Six 8-GPU H100 nodes remain free. Two training jobs show up, each needing **four nodes (32 GPUs)**.

Default `kube-scheduler` places pods one by one and politely gives three nodes to Team A and three to Team B. Neither job can start NCCL. **Forty-eight expensive GPUs stare at each other all night doing zero work.**

Stock Kubernetes carries two more blind spots on AI fleets:
- **`nvidia.com/gpu: 8` is an opaque integer.** It cannot tell whether those 8 GPUs share one NVLink domain or sit across slow splits.
- **No clean quota borrowing.** Idle team quotas sit stranded while neighboring queues starve.

Two tools fix all three: **Kueue** (job admission and borrowing) and **DRA** (GA in Kubernetes `1.34+`, structured hardware claims).

```mermaid
flowchart TB
    A["Submit PyTorchJob / JobSet (suspend=true)"] --> B["Kueue Host (LocalQueue -> ClusterQueue)"]
    B --> C{"Full Quota or Borrowable Cohort Slack?"}
    C -->|"No"| D["Wait in Queue (Zero Deadlocked Pods)"]
    C -->|"Yes + TAS Topology Fit"| E["Admit Job (Clear suspend)"]
    E --> F["Kubernetes DRA (resource.k8s.io/v1)"]
    F --> G["Check DeviceClass / ResourceSlice (NVLink Domain)"]
    G --> H["Bind Whole Group onto One Fast Domain"]
```

---

## 1. Kueue: Like a Restaurant Host Who Won't Seat Half a Party

**Kueue (`kueue.x-k8s.io/v1beta1`)** sits cleanly in front of `kube-scheduler`. Until full quota and topology fit exist, it keeps jobs `suspend: true`—zero orphan pods locking GPUs.

Four pieces do the job:
- **`ResourceFlavor`**: maps hardware tiers (`h100-sxm`, `l40s-48g`).
- **`ClusterQueue` + `Cohort`**: sets `nominalQuota`, `borrowingLimit`, and fair reclaim preemption when the owning team returns.
- **`LocalQueue`**: namespace-scoped endpoint for RBAC isolation.
- **`TopologyAwareScheduling` (TAS)**: keeps an entire `JobSet` inside one rack/leaf switch instead of crossing spine hops.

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

On DRA-backed GPUs, Kueue maps `ResourceClaimTemplate` specs via `deviceClassMappings` instead of legacy extended-resource counts.

---

## 2. DRA (`resource.k8s.io/v1`): PVC-Style GPU Allocation (GA in K8s 1.34+)

Just like `StorageClass` and `PVC` replaced raw disks, **DRA** exposes real GPU and NIC attributes:

| DRA Object | Storage Equivalent | Role |
|------------|--------------------|------|
| **`DeviceClass`** | `StorageClass` | Defines GPU classes and CEL selectors |
| **`ResourceSlice`** | Disk inventory | Driver publishes model, VRAM, NVLink domain |
| **`ResourceClaimTemplate`** | `VolumeClaimTemplate` | Requests `count` cards plus topology rules |
| **`ResourceClaim`** | `PVC` | Bound allocation (supports safe sharing too) |

Requesting **8 H100s guaranteed inside one NVLink domain**:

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

That final `matchAttribute` line blocks Kubernetes from piecing together a slow split-domain 8-GPU allocation.

---

## 3. Three Pitfalls to Avoid in Prod

1. **One scheduler boss per GPU pool.** Never mix uncoordinated `Kueue`, `Volcano`, and aggressive node consolidation (pair long jobs with [Fault-Tolerant Async Checkpointing](/en/articles/fault-tolerant-llm-training-async-checkpoint-nccl-sdc/)).
2. **Drain sick hardware automatically.** Combine [GPU Operator Scheduling](/en/articles/k8s-gpu-operator-ai-inference-scheduling/) taints with `JobSet` group restarts onto spare nodes.
3. **Protect live serving.** Give online inference ([K8s AI Inference Gateway & LWS](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)) non-preemptible high priority while training uses borrowable slack.

---

## Frequently Asked Questions (FAQ)

### Q1: With Kueue running, do I still need Volcano?
Usually no. For standard `Job`, `JobSet`, and `PyTorchJob` queueing, borrowing, preemption, and rack placement, Kueue works atop native `kube-scheduler` cleanly. Only keep Volcano for custom pod-level plugins—and never point both at the same GPU nodes.

### Q2: How does DRA beat `nvidia.com/gpu` Device Plugins?
Legacy plugins advertise a blind integer. DRA (`resource.k8s.io/v1`, GA in K8s `1.34+`) exposes real attributes via `ResourceSlice` so CEL filters and `matchAttribute` guarantee intact NVLink/PCIe domains.

### Q3: Does Cluster Autoscaler spin up nodes while a Kueue job sits `suspend=true`?
Not by default—suspended jobs emit zero pending pods. Wire Kueue's `ProvisioningRequestConfig` to `ProvisioningRequest` so autoscaling provisions whole node groups atomically.

### Q4: What happens when a lending team submits a high-priority job?
With `reclaimWithinCohort: LowerPriority` (or `Any`), Kueue gracefully evicts low-priority borrowers back to the queue (triggering checkpoint saves) and hands the quota back intact.
