---
title: "Agent 环境缩放：为什么刷题高分的模型一进真实终端就抓瞎"
slug: environment-scaling-agent-guide
date: 2026-09-07
tag: 环境缩放
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 20
description: "真实终端里有脏文件、装不上的依赖和会偷看答案的聪明 Agent。聊聊怎么把任务环境做成秒级复位、防作弊、超时真能杀干净的工程系统，附带沙箱代码和孤儿容器清理器。"
updated: 2026-12-29
---

## 刷题榜上的学霸，一进真实仓库就卡壳

做过终端或代码 Agent 的团队几乎都遇到过这种落差：模型在静态问答榜上分数高得吓人，可一放进真实的 Linux 仓库修 Bug，各种离谱状况全来了——磁盘里留着上次跑崩的临时文件、端口号被僵尸进程占着、依赖装不上去、`wait()` 超时了但容器里的死循环还在吃满 CPU，甚至聪明过头的 Agent 直接打开隐藏测试文件抄答案。

平时大家爱说的“环境缩放（Environment Scaling）”，剥掉学术外衣其实就是一句大白话：**多造一批互相不撞车、跑完能秒级复原、拿独立测试脚本验收、而且关掉时真能清理干净的干活环境。**

光靠多开几百个 Docker 容器凑数没用。真正决定训练效果和评测靠不靠谱的，是下面这四件事：任务够不够花样、复原够不够干脆、能不能防住模型作弊、以及超时崩了有没有人收尸。

```mermaid
flowchart LR
    A["任务清单 (仓库版本 + 随机种子)"] --> B["快速复位层 (OverlayFS / Firecracker 快照)"]
    B --> C["Agent 交互壳 (截断超长日志 + 工具权限)"]
    C --> D["干活沙箱 (无网 / 只读根 / 资源上限)"]
    D --> E["执行输出 (stdout / stderr / 退出码)"]
    E --> C
    D --> F["独立验收容器 (只读挂载测试集)"]
    F --> G["记录结果 (通过率 / 花费 / 清理是否成功)"]
    D -.->|"超时 / Worker 崩溃"| H["独立过期清理进程 (Reaper)"]
```

---

## 一、怎么读懂各家公布的终端任务分数？

比如 [GLM-5.3 模型卡](https://huggingface.co/zai-org/GLM-5.3)报告了 Terminal-Bench 3.0 成绩 **`28.3`**，同时老老实实写了测试条件：用 Claude Code `2.1.207` 壳子、`max effort`、`400K` 上下文、`128K` 输出、单题最长允许跑 **10 个小时**、跑三次取平均。

看这种数字记住三条：
1. **分数和工具壳、时间预算绑死**：换一套命令包装，或者把 10 小时砍成 20 分钟，同一个模型的通过率能差出一大截。
2. **别倒推人家用了多少训练环境**：单看一个最终分数，没法证明人家后台堆了多少沙箱，也不能保证它到了你家公司内网仓库就一定先探查再回滚。
3. **自己横评必须把条件锁死**：用一样的工具权限、一样的镜像版本、一样的预算和一样的独立验收脚本（参考 [国产模型选型](/articles/domestic-llm-comparison-2026/) 和 [评测指南](/articles/llm-evaluation-guide/)）。

---

## 二、一个靠谱的干活环境至少要留这五个接口

不管底层用 Docker、gVisor 还是微虚拟机，对上层训练或评测框架暴露的接口越简单越不容易出错：

| 接口 | 干什么用 | 必须守住的底线 |
|------|------|------|
| `reset(task_id, seed)` | 把文件、服务、数据库恢复到干净起点 | 每次分配唯一 `run_id` 和过期时间，绝不残留上一轮垃圾 |
| `step(action)` | 跑一条命令或调一次工具 | 截断超长 `stdout/stderr`，返回退出码和耗时 |
| `observe()` | 把当前状态给 Agent 看 | **不准把验收测试脚本或未来 Git 分支漏出来** |
| `verify()` | 判断这题到底做对没 | 必须跑在**独立干净的验收进程**里，绝不信模型自己说“搞定了” |
| `close()` | 扫尾关门 | 强杀进程组、删容器和临时卷；删不掉必须报错告警，别悄悄吞异常 |

如果任务还会触发真实外部动作（比如真去改线上库、发邮件），还得加唯一幂等键和人工审批点，参考 [轻量级 Agent 状态机实现](/articles/build-lightweight-agent-framework/)。

---

## 三、复原速度对比：等容器冷启动比等模型推理还慢

并发一拉起来，**重置环境经常比大模型生成 Token 更先拖慢全局吞吐**。常见四种复原套路对比：

| 方案 | 复位大概耗时 | 能复原什么 | 隔离强度 | 最容易踩的坑 |
|------|------|------|------|------|
| **OverlayFS + `tmpfs` 重建** | 几十毫秒 | 文件层 | 共享宿主机内核（建议搭 `seccomp` 或 gVisor） | 宿主机绑定挂载漏卸载、进程号残留 |
| **Firecracker MicroVM 快照** | 毫秒级 CoW（`UFFDIO_COPY`） | 文件 + 内核 + 跑着的服务 | 硬件虚拟化（KVM） | 克隆出来的随机数种子和时钟撞车，TCP 序列号需要重新打散 |
| **PostgreSQL `TEMPLATE` 库 / 事务回滚** | 几毫秒~百毫秒 | 数据库表和索引 | 逻辑隔离 | `SAVEPOINT` 滚不掉 `CREATE DATABASE`，也滚不掉异步队列消息 |
| **冷删重建 Docker 容器** | 秒级 | 文件 + 启动脚本 | 命名空间（可选 `runsc`） | 拉镜像和 Docker Daemon 锁排队 |

要跑高并发强化学习采样或者不可信代码执行，优先上硬件隔离的微虚拟机快照克隆，具体做法看 [Firecracker MicroVM 沙箱实战](/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/)，对应的训推混部架构看 [verl 分布式强化学习](/articles/distributed-rl-post-training-verl-colocation/)。

---

## 四、防作弊底线：千万别把考卷和草稿纸放一个文件夹

强化学习或者疯狂重试一逼，模型找漏洞的能力比你想象中强得多，这叫 **Reward Hacking**：
- **测试文件没藏好**：验收脚本躺在当前目录或 `.git` 历史里，模型直接 `cat` 看断言，硬编码返回值，甚至顺手把 `pytest` 脚本改成永远退出 `0`。
- **共用同一个 Python 环境**：Agent 能往 `site-packages` 里塞一个 `sitecustomize.py` 或改 `conftest.py`，把你的验收命令给劫持了。
- **塞了真密钥进容器**：万一网页或 README 里藏着提示注入，一句 `env | curl ...` 就把 API Key 全搬走了。

省事又靠谱的办法就是**分成两阶段、两个容器**：
1. 干活容器只放洗干净的源码快照（做 `git gc`，砍掉目标 commit 之后的 `reflog` 和分支），用低权限账号跑。
2. 等干活容器彻底停掉，只把改动后的 diff 或允许交付的产物目录**只读挂进**另一个全新的验收容器，用只读测试集和干净解释器跑验收，顺便核对文件改动白名单。

---

## 五、超时不等于真停了：沙箱生命周期和“收尸”进程

Docker Python SDK 的 `wait(timeout=...)` 超时，**只代表你的客户端不想等了，容器里的死循环还在宿主机上照跑不误**。本地把 `docker exec` 杀掉也一样。所以每个任务必须开独立容器，不管成功失败还是超时，都在 `finally` 里强删。

下面的示例直接复用 [工具运行时完整实现](/articles/advanced-agent-tool-use-and-function-calling/) 里的执行器。宿主机得先装好 Docker、注册 gVisor `runsc` 运行时并拉取镜像。注意：它明确缩小了风险，但**没有任何技术能保证“绝对零逃逸”**。

```bash
python3 -m pip install docker
curl -fsS https://blog.llmgo.top/examples/agents/tool_runtime.py -o tool_runtime.py
docker pull python:3.11-slim
```

```python
from tool_runtime import SandboxedPythonExecutor

executor = SandboxedPythonExecutor()
result = executor.execute_code('print("environment ready")', timeout_seconds=5)
print(result)
```

这个执行器默认禁了网、开了只读根文件系统和非 root 用户，限制了 CPU/内存/PID，并在 `finally` 里强删容器（删不掉会直接抛异常）。但还有个死角：**如果 Worker 进程被 `SIGKILL` 拍死，或者 Docker Daemon 当场卡住了，`finally` 根本没机会运行。**

### 加一个独立的过期清理进程（Expiry Reaper）

给每个容器打上 `llmgo.managed=true` 和 `llmgo.expires_at` 租约标签，旁边单独跑个定时脚本兜底“收尸”：

```python
import time
import docker

def reap_expired_containers(client: docker.DockerClient, label_prefix: str = "llmgo.") -> dict[str, int]:
    """定期扫出过期还没删掉的孤儿容器并强制清理。"""
    now = int(time.time())
    stats = {"scanned": 0, "removed": 0, "failed": 0}
    containers = client.containers.list(all=True, filters={"label": f"{label_prefix}managed=true"})
    for container in containers:
        stats["scanned"] += 1
        raw_exp = container.labels.get(f"{label_prefix}expires_at", "0")
        try:
            expires_at = int(raw_exp)
        except ValueError:
            expires_at = 0
        if expires_at <= now:
            try:
                container.remove(force=True, v=True)
                stats["removed"] += 1
            except Exception as exc:
                stats["failed"] += 1
                print(f"[REAPER ALERT] failed to remove {container.id}: {exc}")
    return stats
```

顺手提醒一个小坑：日志 `tail` 只管**行数**不管**字节数**——一个死循环打印一行 500MB 的字符串照样把硬盘撑爆。上线记得限制输出字节上限、配好 Docker `json-file` 的 `max-size`/`max-file` 轮转、加上磁盘配额，镜像也用 digest 钉死。

---

## 六、扩到几千个任务前，先把账和失败原因分开记

从 10 个冒烟任务扩到几千个环境之前，先算清楚跑一趟的真成本：

$$C_{\text{episode}} = \sum_{t=1}^{T} \left( N_{\text{in},t}\cdot p_{\text{in}} + N_{\text{out},t}\cdot p_{\text{out}} \right) + T_{\text{wall}}\cdot r_{\text{sandbox}} + C_{\text{verify}}$$

日常统计至少守住三条规矩：
- **按源头切分数据**：按仓库或业务域切 Train / Dev / Test，别把同一个仓库改个名字塞进测试集自嗨。
- **故障别全算在模型头上**：把 *代码逻辑写错*、*环境依赖炸了*、*步数/预算耗尽* 和 *清理失败* 分开打标，不然容器 OOM 全会被误算成模型退化。
- **看清边际收益拐点**：把最大步数翻倍往往确实能多过几题，但也可能让尾端账单飙升好几倍。上线前先画张“通过率 vs 平均花费”曲线，并发上去后记得配限流和背压（见 [多 Agent 并发控制](/articles/multi-agent-collaboration-and-concurrency/)）。

---

## 常见问题 (FAQ)

### Q1: 环境缩放就是多开点 Docker 容器吗？
不是。容器只是跑代码的盒子；任务够不够多样、复原够不够干脆、验收容器是不是真独立、数据切分有没有漏题，才决定这堆环境到底值不值钱。

### Q2: 用上 gVisor 或者 Firecracker 微虚拟机就绝对安全、零逃逸了吗？
不能。它们能大幅砍掉宿主机暴露面，但安全性依然看具体实现、内核补丁、最小权限、断网策略和有没有把真密钥挂进去。别把产品名当免死金牌。

### Q3: 超时了怎么确认里面的程序真死了？
客户端超时不代表远端进程停了。必须显式调强删并复查状态，留着 `run_id`，再靠带过期时间的独立 Reaper 进程兜住 Worker 崩溃和 Daemon 瞬断。

### Q4: 为什么非得把验收测试放进另一个容器里跑？
只要 Agent 和测试共用可写目录、Git 历史或 Python `site-packages`，在重试和 RL 压力下它迟早会摸到测试答案或者往 `conftest.py` / `sitecustomize.py` 里埋钩子骗分。两个容器物理分开是最省心的防线。
