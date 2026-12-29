---
title: "K8s 大规模 GPU 批调度实战：Kueue、DRA 动态资源分配与拓扑感知"
slug: k8s-batch-scheduling-kueue-dra-gpu-topology
date: 2026-12-29
tag: GPU 批调度
tagClass: tag-blue
category: 云原生
series: container-k8s
seriesOrder: 15
description: "从经典 Device Plugin 演进至 Kubernetes 1.34+ GA 的 DRA（resource.k8s.io/v1）与 Kueue（kueue.x-k8s.io/v1beta1）批调度体系：拆解全有或全无 Gang Scheduling、TAS 拓扑感知与多租户配额借用。"
updated: 2026-12-29
---

## 一、为什么默认 `kube-scheduler` 会把 GPU 训练集群调成死锁？

原生 Kubernetes 调度器面向**无状态微服务单 Pod** 设计，在面对百卡/千卡分布式大模型训练时会瞬间暴露三大硬伤：
1. **部分分配死锁（Lack of Gang Scheduling）**：两个 `4-Pod`（每 Pod `8` 卡）任务抢 `6` 台节点，各拿到 `3` 台节点 → 两个任务都启动不了 NCCL 通信，**整集群 48 张 GPU 100% 空转死锁**！
2. **`nvidia.com/gpu: 8` 整数黑盒盲区**：经典 Device Plugin 只把 GPU 当作无属性整数计数，无法表达“这 8 张卡必须同处一个 NVLink/NVSwitch 域”、“挂载对应 NUMA 的 RoCE 网卡”或“按 MIG/共享内存约束筛选设备属性”。
3. **无集群级多租户借用与公平抢占**：研发团队 A 白天占空配额、团队 B 排队干等，缺乏跨队列 Cohort 借用与优先级抢占机制。

```mermaid
flowchart TB
    A["用户提交 PyTorchJob / JobSet (suspend=true)"] --> B["Kueue 控制面 (LocalQueue -> ClusterQueue)"]
    B --> C{"配额充足 或 可从 Cohort 借用?"}
    C -->|"否"| D["队列挂起等待 (零 Pod 占卡死锁)"]
    C -->|"是 + 拓扑感知 TAS 匹配"| E["写入 Admission (解除 suspend)"]
    E --> F["Kubernetes DRA 控制器 (resource.k8s.io/v1)"]
    F --> G["匹配 DeviceClass / ResourceSlice (NVLink + NIC 属性)"]
    G --> H["Binding 落盘至最优拓扑节点池 (整组启动 NCCL)"]
```

## 二、Kueue：队列准入、Cohort 配额借用与 TAS 拓扑感知

与重造调度器不同，**Kueue（`kueue.x-k8s.io/v1beta1`）**站在 `kube-scheduler` 之上，作为轻量 **Job 级准入控制平面**：在配额与资源充足前将 Job 保持 `suspend: true`，绝不创建占用 GPU 的孤儿 Pod。

核心抽象四件套：
- **`ResourceFlavor`**：映射算力等级或节点标签（例如 `h100-sxm-80g` 与 `l40s-48g`）；
- **`ClusterQueue` + `Cohort`**：声明团队配额（`nominalQuota`）与可向同 Cohort 空闲池借用的上限（`borrowingLimit`），支持高优先级任务按规约抢占借出方；
- **`LocalQueue`**：挂载在各业务 Namespace 下，隔离用户权限；
- **`TopologyAwareScheduling`（TAS）**：配合 `Topology` CRD 声明机架/Leaf 交换机层级（如 `kubernetes.io/hostname` → `topology.k8s.io/rack` → `spine`），优先把整个 `JobSet` 塞进同一 Leaf/NVLink 域，压低跨 Spine AllReduce 流量。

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

> **提示**：对于 **DRA** 资源，Kueue 支持在 `ResourceFlavor` / `ClusterQueue` 中通过 `deviceClassMappings` 将 `ResourceClaimTemplate` 映射成可计费配额（无需继续依赖 `extendedResourceName` 黑盒计数）。

## 三、DRA（Dynamic Resource Allocation）：Kubernetes 1.34+ GA 的结构化硬件描述

经典 Device Plugin 在 `1.34` 之后正逐步由 **DRA（`resource.k8s.io/v1`，在 Kubernetes 1.34+ 达到 GA）** 接棒，核心思路是像 **PVC / StorageClass** 一样管理 GPU 与高速网卡：

| DRA 对象 | 类似存储对象 | 工程职责 |
|------|------|------|
| **`DeviceClass`** | `StorageClass` | 管理员定义“什么是 H100 GPU / NVLink 域”，提供 CEL 选择器 |
| **`ResourceSlice`** | 节点上报盘符 | 硬件驱动（如 NVIDIA DRA Driver）主动上报每张卡的型号、显存、NVLink/PCIe 拓扑属性 |
| **`ResourceClaimTemplate`** | `VolumeClaimTemplate` | 业务 Pod/JobSet 声明需要几张满足 CEL 约束的 GPU，支持 `Exactly` / `MatchAttribute` |
| **`ResourceClaim`** | `PVC` | 动态实例化绑定给具体 Pod，允许**多容器安全共享同一张 GPU**或指定跨设备强亲和 |

### 结构化申请 8 张同 NVLink 域 GPU 的 YAML 示例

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

注意上述 **`constraints.matchAttribute: "gpu.nvidia.com/nvlinkDomain"`**：如果节点上虽然凑够了 8 张空闲卡，但它们分属不同的跨槽/跨交换域，调度器会**自动拒配**而不是硬塞出一个通信性能腰斩的残次作业！

## 四、生产联合编排避坑清单

1. **避免双调度器抢占冲突**：不要同时在同一个节点池混跑 `Kueue`、`Volcano` 与 `Karpenter` 未协调的 `Consolidation`，否则扩缩容节点驱逐可能反复打断长程训练（详见 [分布式容错与异步 Checkpoint](/articles/fault-tolerant-llm-training-async-checkpoint-nccl-sdc/)）。
2. **配合 `PodGroup` / `JobSet` 故障域重启策略**：多机训练中只要 `1` 张卡硬件掉卡，必须协调全组重建或切入热备节点（Spare Pool），并结合 [K8s GPU Operator 与基础调度](/articles/k8s-gpu-operator-ai-inference-scheduling/) 做好健康检查与节点自动污点隔离（`Taint`）。
3. **在线推理与离线训练混部隔离**：实时推理（[K8s AI 推理网关与 LWS 路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)）设置高 `PriorityClass` + 不可抢占保护，离线批训练仅使用弹性 `borrowing` 配额，防止大训练抢占打崩线上 `TTFT` SLA。

---

## 常见问题 (FAQ)

### Q1: Kubernetes 有了 Kueue 之后，还需要 Volcano 吗？
不一定。如果你的诉求聚焦在 **标准 `Job` / `JobSet` / `PyTorchJob` 的队列准入、Cohort 配额借用、公平抢占与拓扑感知**，Kueue 复用原生 `kube-scheduler` 且入侵性极低；只有需要深度定制 Pod 级调度打分插件且已深度绑定 Volcano CRD 时才继续保留 Volcano，切勿对同一批 GPU 节点双管齐下。

### Q2: 为什么 DRA（`resource.k8s.io/v1`）比传统 `nvidia.com/gpu` Device Plugin 更适合现代 AI 集群？
Device Plugin 只能上报一个不透明整数，无法表达显存大小、NVLink 域、PCIe Switch 亲和或安全多容器共享。DRA 通过 `ResourceSlice` + CEL 属性选择器与 `matchAttribute` 约束，把 GPU 和高速网卡变成一等结构化可调度资源，并在 Kubernetes 1.34+ 进入 GA 稳定期。

### Q3: Kueue 挂起等待（`suspend=true`）期间，会触发节点自动扩缩容（Cluster Autoscaler）吗？
默认不会，因为挂起的 Job 不创建 Pod。需要配合 `Cluster Autoscaler` 的 `ProvisioningRequest`（Kueue `ProvisioningRequestConfig`）集成，先由 Kueue 向扩缩容层申请**整组节点容量（Atomic Provisioning）**，节点就绪后再解除挂起，彻底消除“扩了 3 台缺 1 台空烧钱”的现象。

### Q4: 开启 Cohort 配额借用后，出借方突然提交高优训练任务怎么办？
启用 `reclaimWithinCohort: LowerPriority`（或 `Any`）。Kueue 会优雅驱逐借用方低优作业将其重新放回队列挂起（触发作业层 Checkpoint 保存），回收完整节点组归还给出借方，确保资源既不闲置又能守住核心团队 SLA。
