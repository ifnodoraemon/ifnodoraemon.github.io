---
title: "Lossless Ethernet for AI: How One Dropped Packet Stalls Hundreds of H100s"
slug: lossless-ethernet-rocev2-dcqcn-pfc-deadlock-uec
date: 2026-12-29
tag: Lossless Networking
tagClass: tag-blue
category: Computer Networking
series: computer-networking
seriesOrder: 14
description: "Web sites shrug off a dropped packet. On RoCEv2 AI clusters, one drop triggers Go-Back-N replays and freezes AllReduce across hundreds of GPUs. Highway analogies for ECN/DCQCN, PFC deadlocks, headroom math, and UEC."
updated: 2026-12-29
---

## One Lost Packet, Hundreds of Idle H100s

A normal website drops a packet, TCP quietly resends it, and nobody notices.

AI training clusters aren't so forgiving. As we saw in [RDMA Kernel Bypass & Queue Pairs](/en/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/), many **RoCEv2 (UDP/`4791`)** RNICs use blunt **Go-Back-N** recovery: lose **one** packet in flight and the sender replays the entire window while slamming its rate down. Because synchronous `NCCL AllReduce` waits for the slowest link, hundreds of GPUs stall together.

Ethernet solves this with two layers—think of driving on a highway:
1. **ECN + DCQCN (yellow light, tap the brakes)**: when queues grow, switches stamp `CE` in the IP header so receivers send a `CNP` asking senders to ease off early.
2. **PFC (slam the highway gate)**: if buffers still near full, the switch sends a hop-by-hop `PAUSE` frame telling the upstream priority queue to stop entirely rather than drop a frame.

```mermaid
sequenceDiagram
    participant S as "Sender RNIC (RP)"
    participant SW as "Switch (CP)"
    participant R as "Receiver RNIC (NP)"
    S->>SW: "RoCEv2 Packet (DSCP=26)"
    Note over SW: "Queue passes K_min / K_max -> mark ECN=CE"
    SW->>R: "Marked Packet (CE)"
    R-->>S: "CNP Packet (higher-priority NON-PFC queue)"
    Note over S: "Tap the brakes smoothly, recover later"
    Note over SW: "Only if queue hits XOFF -> emit PFC PAUSE"
```

---

## 1. Keep Yellow Lights Well Before the Gate: `K_min < K_max < PFC XOFF`

**Never let PFC act as everyday congestion control.** PFC is a circuit breaker; absorb normal microbursts inside ECN/DCQCN:

- **`K_min`**: start marking `ECN=CE` probabilistically.
- **`K_max`**: mark `100%` of packets to slow senders aggressively.
- **PFC `XOFF`**: sit well above `K_max`, with extra **headroom** ("braking distance") above it.

On a `400 Gbps` (**`50 GB/s`**) link, frames already in flight keep arriving during the ~`3 µs` pause round trip (fiber flight `~5 ns/m` + serialization + MAC latency):

$$\text{Headroom} \ge 50\text{ GB/s} \times 3\text{ }\mu\text{s} = 150\text{ KB}$$

Add safety margin for MTU rounding and bursts—otherwise packets still spill and drop even with PFC turned on.

---

## 2. Two Ways PFC Ruins Your Night

### Pause Storms (One Bad NIC Freezes Healthy Neighbors)
One degraded NIC stops draining packets. Its ToR fills up and pauses the Spine; the Spine fills up and pauses innocent ToRs. **One sick server stalls an entire healthy rack.**

### Cyclic PFC Deadlocks
A routing hiccup creates a wait ring `SW1 → SW2 → SW3 → SW1`. Every switch pauses its neighbor forever—cluster throughput drops to **zero** with no self-recovery.

### Three Mandatory Defenses
1. **VIP lane for CNPs**: keep RoCE data on e.g. `Priority 3 (DSCP 26)` (lossless), and **put CNP control packets on a higher non-PFC queue (`Priority 6 / DSCP 48`)** so "slow down!" never gets stuck behind paused data.
2. **PFC Watchdog**: if a port stays paused longer than `~200–400 ms`, suppress PFC briefly and drop stuck frames. Losing one flow beats deadlocking the fabric.
3. **Loop-free Clos paths**: strict valley-free Spine-Leaf routing plus fast BFD failover to isolate flaky optics.

---

## 3. ECMP Collisions & Ultra Ethernet (UEC)

Classic 5-tuple ECMP pins each QP's elephant flow to one uplink—colliding two big flows on one fiber while parallel fibers sit empty. Modern AI Ethernet fixes this two ways:
- **Packet spraying / adaptive routing**: spread packets from one message across every equal-cost spine link.
- **Ultra Ethernet Consortium (UEC / UET)**: retires RoCEv2's brittle trio (strict ordering, zero loss, Go-Back-N) with **out-of-order direct memory placement, selective repeat retransmission, and live telemetry**—bringing InfiniBand-grade efficiency to tougher Ethernet fabrics (see [GB200 NVL72 SuperPoDs & NCCL Collectives](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/)).

---

## Frequently Asked Questions (FAQ)

### Q1: Why can't CNP packets share the RoCE PFC queue?
When congestion pauses the data queue, CNPs stuck inside never reach the sender—making the pileup worse. Give CNPs a higher-priority non-PFC queue.

### Q2: `PFC Pause` counts are spiking and throughput hit zero—where do I look first?
Compare `ECN mark` vs `PFC`: if `PFC >> ECN`, watermarks are inverted. Then hunt for slow/failing receiver NICs and check whether PFC Watchdog logged recovery drops.

### Q3: Won't raising `K_min`/`K_max` close to `XOFF` boost throughput?
No—you move the yellow light right onto the brick wall. Bursts smash straight into hard `PAUSE` frames instead of gently slowing down.

### Q4: What is UEC's biggest win over classic RoCEv2?
Resilience. Multipath spraying, out-of-order DMA writes, and selective repeat drop the fragile zero-loss requirement and cut deadlock risk across massive clusters.
