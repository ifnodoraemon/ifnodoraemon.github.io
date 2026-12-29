---
title: "Lossless Ethernet for AI Clusters: RoCEv2, PFC Deadlock, DCQCN & UEC"
slug: lossless-ethernet-rocev2-dcqcn-pfc-deadlock-uec
date: 2026-12-29
tag: Lossless Networking
tagClass: tag-blue
category: Computer Networking
series: computer-networking
seriesOrder: 14
description: "Deep dive into RoCEv2 lossless Ethernet at GPU cluster scale: PFC backpressure and deadlock risks, ECN/CNP/DCQCN threshold math, headroom sizing, PFC Watchdog, packet spraying, and UEC."
updated: 2026-12-29
---

## 1. Why RoCEv2 Breaks on Standard Lossy Ethernet

As covered in [RDMA Kernel Bypass & Queue Pairs](/en/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/), classic **RoCEv2** encapsulates InfiniBand transport over UDP/`4791` assuming near-zero packet loss. Most deployed RNICs rely on **Go-Back-N** recovery: a single dropped frame replays the entire in-flight window and collapses sending rates—stalling synchronous **NCCL AllReduce** collectives across the entire job.

Running AI workloads over Ethernet therefore combines two layers:
1. **PFC (IEEE 802.1Qbb)**: **lossless safety net** sending hop-by-hop `PAUSE` frames per priority queue before buffers overflow.
2. **ECN + DCQCN**: **proactive rate control** marking IP headers (`CE`) early so senders throttle smoothly *before* PFC fires.

```mermaid
sequenceDiagram
    participant S as "Sender RNIC (RP)"
    participant SW as "ToR/Spine Switch (CP)"
    participant R as "Receiver RNIC (NP)"
    S->>SW: "RoCEv2 Packet (ECT(0) / DSCP=26)"
    Note over SW: "Queue exceeds K_min / K_max -> mark ECN=CE(11)"
    SW->>R: "Marked Packet (CE=11)"
    R-->>S: "CNP Packet (strict high-priority non-PFC queue)"
    Note over S: "RP cuts rate via alpha factor, recovers on timer"
    Note over SW: "If queue still hits XOFF -> emit PFC PAUSE upstream"
```

## 2. DCQCN Watermark Rule: $K_{\min} < K_{\max} < \text{PFC XOFF}$

**Never let PFC act as primary congestion control.** PFC is a circuit breaker; absorb routine microbursts inside ECN/DCQCN:

- **$K_{\min}$**: queue depth where probabilistic `ECN=CE` marking begins;
- **$K_{\max}$**: queue depth where marking reaches `100%`;
- **PFC `XOFF`**: strictly above $K_{\max}$, leaving enough **headroom** to absorb in-flight bytes after asserting `PAUSE`.

For a `400 Gbps` (`50 GB/s`) link with ~`3 µs` round-trip pause reaction delay (fiber flight time `~5 ns/m` + serialization + MAC latency):

$$\text{Headroom} \ge B \times RTT_{\text{pause}} = 50\text{ GB/s} \times 3\text{ }\mu\text{s} = 150\text{ KB}$$

Always add safety margin above this floor to absorb MTU rounding and burst frames; otherwise headroom overflows drop packets silently even with PFC enabled.

## 3. PFC Pause Storms & Cyclic Deadlocks

1. **Head-of-line blocking & pause propagation**: a slow receiver or incast fills a ToR queue → ToR pauses Spine → Spine pauses innocent healthy ToRs → **one degraded NIC stalls healthy GPU jobs**.
2. **Cyclic PFC deadlock**: transient routing loops or non-valley-free paths create `SW1 → SW2 → SW3 → SW1` circular buffer waits where every link asserts `PAUSE` forever.

### Three Mandatory Safeguards
- **Strict priority separation**: run RoCE data on e.g. `Priority 3 (DSCP 26)` (lossless) and **CNP packets on a higher non-PFC queue (e.g., `Priority 6 / DSCP 48`)** so throttling signals never get stuck behind paused data.
- **PFC Watchdog**: when a port stays paused longer than e.g. `200–400 ms`, break the cycle by temporarily suppressing PFC and dropping stuck frames rather than locking up the fabric.
- **Loop-free Clos routing**: enforce strict valley-free Spine-Leaf paths with fast BFD link-down failover.

## 4. ECMP Hash Polarization & Ultra Ethernet (UEC)

Classic 5-tuple ECMP pins entire elephant flows from one QP onto a single spine link—overloading one uplink while parallel links idle. Modern AI Ethernet tackles this along two tracks:
1. **Packet spraying / adaptive routing**: distribute packets of one message evenly across all equal-cost spine links.
2. **Ultra Ethernet Consortium (UEC / UET)**: removes RoCEv2's fragile "strict ordering + zero loss + Go-Back-N" requirements via **native out-of-order DMA delivery, selective repeat retransmission, and modern congestion telemetry**—reducing reliance on PFC and narrowing the gap with InfiniBand (see [Rack-Scale SuperPOD NVL72 & NCCL Collectives](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/)).

---

## Frequently Asked Questions (FAQ)

### Q1: Why must CNP control packets never share the PFC data queue?
If congestion pauses the RoCE data queue and CNPs wait behind it, senders never receive the signal to slow down—making pause propagation worse. Place CNPs in a higher-priority non-PFC queue.

### Q2: If `PFC Pause` counts spike while throughput drops to zero, where do you check first?
Compare `ECN mark` vs `PFC` counters (if `PFC >> ECN`, watermarks are inverted), inspect for slow/failing receiver NICs causing victim-flow backpressure, and check whether PFC Watchdog triggered recovery drops.

### Q3: Why does pushing `K_min`/`K_max` close to PFC `XOFF` hurt performance?
It starves DCQCN of reaction room, slamming bursts straight into hard hop-by-hop `PAUSE` frames and head-of-line blocking instead of smoothly dialing back sender rates.

### Q4: What is UEC's biggest architectural departure from RoCEv2?
Supporting **multipath packet spraying, out-of-order direct memory placement, and selective retransmission** removes the fragile dependency on strict in-order lossless PFC fabrics and Go-Back-N replay storms.
