---
title: "K8s 批调度 GPU：用 Kueue 防死锁，用 DRA 告别“nvidia.com/gpu: 8”黑盒"
slug: k8s-batch-scheduling-kueue-dra-gpu-topology
date: 2026-12-29
tag: GPU 批调度
tagClass: tag-blue
category: 云原生
series: container-k8s
seriesOrder: 15
description: "还剩 6 台 8 卡机，两个要 4 台的训练任务各拿 3 台，48 张 H100 空转一整夜。拆解 Kueue 整组准入借配额和 Kubernetes 1.34+ GA 的 DRA 动态硬件拓扑分配。"
updated: 2026-12-29
---

## 两个训练任务各拿了 3 台机器，48 张 H100 大眼瞪小眼空转一整夜

想象一个特别真实的数据中心事故现场：

集群里最后还剩 **6 台** 8 卡 H100 节点。这时候两个团队同时提交了需要 **4 台机器（32 张卡）** 的训练任务。

K8s 默认调度器一碗水端平，按单个 Pod 挨个往里塞——给甲队分了 3 台，给乙队也分了 3 台。结果两边都凑不齐 32 张卡拉起 NCCL，**48 张昂贵的显卡就这么互相等着，空转了一整夜**。

光有这一个毛病还不够，原生 K8s 在管 GPU 集群时还有俩硬伤：
- **`nvidia.com/gpu: 8` 就是个瞎子整数**：它只知道“这台机器有 8 张卡”，根本不知道这 8 张卡是不是连在同一个 NVLink 域上，也不知道网卡挂在哪个 NUMA 槽下面。
- **团队之间借不出卡**：甲队白天占着配额不用，乙队排队急得跳脚，没有统一借用和公平抢占规矩。

这篇聊的就是社区用来治这三个毛病的两件利器：**Kueue**（管排队和借配额）和 **DRA**（K8s `1.34+` 正式 GA，把硬件属性摆上台面）。

```mermaid
flowchart TB
    A["提交 PyTorchJob / JobSet (先 suspend=true)"] --> B["Kueue 门迎 (LocalQueue -> ClusterQueue)"]
    B --> C{"配额凑齐了吗? 能不能向隔壁 Cohort 借?"}
    C -->|"没凑齐"| D["门口排队等 (一个 Pod 都不许先进去占座)"]
    C -->|"凑齐 + 拓扑匹配"| E["放行解除 suspend"]
    E --> F["Kubernetes DRA (resource.k8s.io/v1)"]
    F --> G["按 DeviceClass / ResourceSlice 核对 NVLink 域"]
    G --> H["整组落地同一拓扑域, 马上拉起 NCCL"]
```

---

## 一、Kueue：像聪明的餐厅领位——没凑齐一桌人绝不放进门占座

**Kueue（`kueue.x-k8s.io/v1beta1`）**不替换 `kube-scheduler`，就安安静静站在它前面当个门迎：配额和整组节点没凑齐之前，把 Job 死死按在 `suspend: true`，连一个孤儿 Pod 都不建。

核心就四个概念：
- **`ResourceFlavor`**：给机器贴硬件标签（比如 `h100-sxm` 和 `l40s-48g`）。
- **`ClusterQueue` + `Cohort`**：写清楚各团队自己的配额（`nominalQuota`），以及闲着时允许借出去多少（`borrowingLimit`）。正主回来交高优任务，还能按规矩优雅回收。
- **`LocalQueue`**：放在各个业务 Namespace 下面，方便管权限。
- **`TopologyAwareScheduling`（TAS）**：告诉 Kueue 哪些节点在同一个机架/Leaf 交换机下，尽量把整个 `JobSet` 塞在最近的一跳里，少走跨 Spine 流量。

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

要是底层换成了 **DRA** 资源，Kueue 还能用 `deviceClassMappings` 直接把 `ResourceClaimTemplate` 记进配额里，不用再依赖老的整数扩展资源名。

---

## 二、DRA（`resource.k8s.io/v1`）：像申领云盘一样精确申领显卡

过去我们用 `StorageClass` + `PVC` 早就把硬盘玩明白了；**Kubernetes 1.34+ GA 的 DRA** 就是把同一套思路搬给了 GPU 和高速网卡：

| DRA 对象 | 类比以前的存储对象 | 干嘛用 |
|------|------|------|
| **`DeviceClass`** | `StorageClass` | 管理员定义“什么是 H100 GPU / NVLink 域” |
| **`ResourceSlice`** | 节点硬盘清单 | 驱动主动上报每张卡的型号、显存、NVLink 域归属 |
| **`ResourceClaimTemplate`** | `VolumeClaimTemplate` | 业务写清楚要几张卡、满足什么筛选条件 |
| **`ResourceClaim`** | `PVC` | 动态分给具体 Pod，甚至能安全地让多容器共享一张卡 |

看一眼怎么精确要 **8 张必须在同一个 NVLink 域里的 H100**：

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

关键就是最后那行 **`matchAttribute: "gpu.nvidia.com/nvlinkDomain"`**。哪怕节点上凑够了 8 张空闲卡，只要它们不在同一个高速域里，调度器宁可拒配也不给你硬拼出一个通信速度腰斩的残废作业。

---

## 三、线上联调别踩的三个坑

1. **同一批 GPU 节点千万别挂两个调度老大**：别把 `Kueue`、`Volcano` 和激进的节点缩容工具（比如没配好白名单的 `Karpenter Consolidation`）混在一池子上，不然训练跑一半突然把你节点回收了（长任务配合 [异步 Checkpoint 与容错自愈](/articles/fault-tolerant-llm-training-async-checkpoint-nccl-sdc/) 才稳）。
2. **坏卡自动摘流**：配合 [K8s GPU Operator 调度](/articles/k8s-gpu-operator-ai-inference-scheduling/) 打污点踢掉故障节点，`JobSet` 检测到单卡掉线就整组拉起热备节点。
3. **保住线上推理的命**：在线推理（[K8s 推理网关与 LWS 路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)）挂高优先级且不可抢占，离线训练只拿可借用的闲置余量，别半夜一个大训练把在线 `TTFT` 打崩。

---

## 常见问题 (FAQ)

### Q1: 上了 Kueue 之后，还要不要留着 Volcano？
大概率不用。如果只需要标准 `Job` / `JobSet` / `PyTorchJob` 的排队、借配额、抢占和机架拓扑亲和，Kueue 直接搭在原生 `kube-scheduler` 上，入侵小得多；除非你们重度依赖 Volcano 定制的 Pod 打分插件，而且**绝对别让它俩同时管同一批 GPU**。

### Q2: DRA（`resource.k8s.io/v1`）到底比 `nvidia.com/gpu` 强在哪？
老插件只能报一个干巴巴的整数；DRA 在 Kubernetes `1.34+` 稳定 GA，能把显存、NVLink 域、PCIe 亲和这些真属性报出来，用 CEL 条件精准挑卡、按组锁定同一个高速域。

### Q3: Job 在 Kueue 里 `suspend=true` 挂着等，会自动触发扩容新节点吗？
默认不会——因为连 Pod 都没建，Autoscaler 看不见。得接上 `ProvisioningRequestConfig`，让 Kueue 一次性申请**一整组节点**，机器全齐了再解除挂起，省得扩了 3 台缺 1 台干烧钱。

### Q4: 借出去的卡，正主团队突然交了高优任务要收回怎么办？
开 `reclaimWithinCohort: LowerPriority`（或 `Any`）。Kueue 会优雅踢掉借卡的低优任务放回队列等（提前写好 Checkpoint），把整组配额原封不动还给正主。
