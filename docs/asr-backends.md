# ASR Backend 配置

跨直播间未来行程通过[行程与联动记忆](streamer-itinerary-memory.md)加入开放声纹候选；
历史计划不构成本场到场或逐句说话人证据，不改变声纹验收阈值。

> **当前状态（2026-10-25）**：默认 backend 是 `paraformer`，生产 Paraformer 配置 post-ASR adaptive speaker（`enable_speaker: true`、`speaker_detection_mode: "auto"`），同时通过 `asr.speaker_processing.mode="auto"` 在繁忙或排队积压时跳过可选说话人工作。生产仅对已确认多人联动的场次启用 20% MOSS 灰度，其余按原房间路由运行（默认 Paraformer + CAM++，受负载准入限制）。本页是 ASR 当前架构和验证的权威文档；具体部署值仍以 `config/default.json`、`config/production.json` 与 `DEFAULT_ASR_CONFIG` 为准。

项目支持 Paraformer、Whisper、SenseVoice、Fun-ASR-Nano、Fun-ASR-Nano vLLM 和 MOSS-Transcribe-Diarize。Nano 的热词接口是官方 `hotwords: list[str]`，更适合做“岁己 / 小岁”这种词的真实热词测试。

岁己房间的生产 Paraformer 流程还支持后置 SenseVoiceSmall 情感分析。它复用 Paraformer 时间轴，不重复 VAD/标点，并把结果提供给晚安回复、漫画脚本和自动切片。配置、输出契约与评分规则见 [sui-emotion-analysis.md](./sui-emotion-analysis.md)。

## 分段设备接力（可选）

`asr.device_handoff.enabled` 在默认配置中关闭、生产配置中开启。标准 `paraformer-zh` 的 CUDA 路由使用
单任务 Python 协调器，接入原 ASR 锁、队列与结果消费者；先退出空闲常驻模型，避免重复占显存。
微调 Paraformer、显式 CPU、SenseVoice、MOSS、Nano 和 Whisper 保留原路线。
是否使用微调模型以实际选中的模型及 profile 为准：`model_profile: "default"` 选择
`paraformer-zh` 时，配置中预留但未启用的 `finetuned_model` 路径不应关闭标准模型接力。
中央队列通过 `ASR_CPU_FALLBACK=1` 准入的任务仍遵守队列轮次和文件锁，获取锁后跳过旧 GPU 等待。

协调器保留原设备配置；只有 CPU 模型子进程隐藏 CUDA，并沿用配置的 4 个推理线程、BelowNormal、EcoQoS
与 E 核策略。转写期间每 5 秒持续观察资源；GPU 连续空闲 `idle_s`（45 秒）且剩余音频至少
`min_remaining_s`（600 秒）才接力。默认空闲条件：利用率低于 40%、显存占比低于 70%、
可用显存至少 4096MiB，且原资源保护配置未要求因游戏而暂停。GPU 边界按扣除本模型 CUDA allocator
后的外部显存用量比较同一预算，避免把自己加载的显存误判为外部压力。采样失败不证明空闲。
可按机器实际余量调节 `gpu_util_pct` 与 `window_s`；较高利用率门槛配合较短目标窗可用部分
GPU 余量提速，但不构成 GPU 配额或游戏帧率保证。游戏进程阻止接力的条件沿用
`resource_guard.pause_when_game_running`；关闭该选项时仍检查利用率和显存。
已有 `CUDA_VISIBLE_DEVICES` 限制仍保留，GPU 采样使用该列表的第一块卡。

每窗最长 120 秒**音频**，在 VAD 观察到的语音结束处提交，不代表等待 120 秒墙钟时间。
Windows 使用 PDH GPU Engine 计数器按 PID 排除当前模型进程，按同一物理引擎累加外部进程，
取最忙引擎；多适配器取保守的全机最大值。GPU Process Memory 计数器与 allocator 记录用于
扣除自身显存。支持计数器时直接复用后台采样，取消原来逐窗固定 1.2 秒的等待。
计数器不可用时，推理中不根据包含自身的总利用率退让，仍观察显存与已配置的游戏保护；
窗口边界保留 1.2 秒安静采样的保守回退。未知或过期观测不证明 GPU 空闲。

请求等待期间每 0.25 秒检查最近资源记录。GPU 外部繁忙持续一个采样周期后可打断当前窗；
显存压力或原游戏保护明确要求退让时无需再等一个周期。CPU 满足连续空闲及剩余时长门槛后，
也可打断当前窗并升至 GPU。已收到的成功结果优先保存；打断时终止并回收隔离模型子进程，
仅在新设备重做尚未提交的窗口，不能跳过音频或复用旧子进程响应。返回 GPU 必须重新满足
完整空闲观察期，防止频繁重载；此策略不覆盖最终说话人/情感后处理。
GPU 档沿用配置中的 `batch_size_s` 与 `batch_size_threshold_s`（生产为 600 / 60）；
CPU 档生产保持 60 / 60，并使用 4 个 PyTorch 线程、1 个 interop 线程和 `inference_batch_size=1`。
实际批量仍受窗口长度和 VAD 分句限制，不保证恢复整场批处理吞吐。当前本机实测记录为：30 秒样本的 2 线程运行约
84.4 秒（模型加载约 38 秒），60 秒样本的 4 线程运行约 63.3 秒（模型加载约 33.5 秒）。两次样本和批长不同，
不能当作严格 A/B；4 线程在较长窗口上已接近实时，且冷启动更短，因此作为生产折中值。
另外，对同一 30 秒样本在同一常驻进程内重复调用的专项测量显示：首次冷启动约 54.7 秒（模型加载约 22.8 秒），
模型复用后的第二次调用约 2.642 秒，约 11.4× 实时；其中 VAD 约 0.102 秒、Paraformer 约 1.713 秒、标点约
0.067 秒，其余时间是音频准备和协议开销。这个 11.4× 是“常驻模型热运行”结果，不能用于承诺首次任务延迟；
因此 CPU fallback 必须复用常驻 worker，不能每个窗口重新加载 Paraformer、VAD 和标点模型。
同设备连续窗口复用已加载的模型进程，不按窗口或 batch 释放模型。CPU 中断升档已经满足的
空闲观察期须保留到 GPU 准入完成，不能提前清零后再次判定不满足而立即退回 CPU。
再次繁忙则先释放 GPU 模型；`asr.cpu_fallback.enabled=false` 时等待 GPU 恢复，
不启动 CPU 转写。允许 CPU 回退时，可用内存达到
`asr.cpu_fallback.min_available_memory_gb`（默认 10GiB，下限 4GiB）时回 CPU，
否则等待。已经加载的 CPU 模型按实际可用内存至少 4GiB 的运行底线继续，避免因自身加载
减少了入场余量而逐窗反复重载；释放后的新 CPU 模型仍须达到入场门槛。
没有操作系统级“只用剩余 GPU”的硬保证；响应受采样、设备释放与模型重新加载耗时影响。
模型加载和单窗请求沿用 `worker_timeout_s`（默认 600 秒）。整场后处理从已探测的录播时长计算预算，
每小时音频给 6 分钟，向上取整到秒，自动计算值最多 60 分钟，并以 `worker_timeout_s` 为下限。
独立模型进程与常驻连接使用同一计算规则。断点恢复仍按整场时长计算，外层任务超时继续生效。

录像一次解码为对齐媒体 PTS 的临时 float32 PCM，约 64KB/秒音频，退出时清理；磁盘不足时失败，
不丢弃已保存分段。独立 `.asr-handoff.json` 保存模型配方、源指纹、音频采样指纹、时长与
原始 FunASR 窗口结果。OS 文件锁限制单写者；每窗原子写入，失败/重试只补缺口。
源、配方不匹配或损坏的接力侧车拒绝复用，应先保留并核对旧侧车。默认模型文件应保持固定，
不要在任务中替换同一路径下的权重。启用房间可导入验证通过的 `.live-asr.json`，只读不回写。
`timings.handoff_*` 记录本次 CPU/GPU 覆盖音频秒数、复用音频、切换次数与转写耗时。
`handoff_interruptions` 记录未完成窗口被打断的次数。`[[ASR_HANDOFF_STATUS]]` JSON 进度标记
包含 `policy_version: 3`（修复 CPU 升 GPU 时空闲计时被提前清零）、累计已保存音频秒数（含复用）、总音频秒数、设备、阶段、窗口和 batch 上限；
Web 按该契约计算速度与剩余转写时间，不把复用进度当作本次处理速度。

整场文字完成后仅执行一次既有说话人、情感与谐音修正，保留输出 JSON/字幕契约。
自动接力范围为文字转写阶段，最终说话人/情感阶段继续遵守原保护和设备策略。
换设备会重新加载模型，通常有数十秒冷启动成本。开启此路线后标准 GPU 任务也按任务加载模型，
不跨任务复用常驻 ASR 权重；短任务可能更慢，应结合真实长录播耗时决定是否启用。
这是同模型分窗推理，分句边界可能与整场推理不同，不能承诺逐字相同。
关闭开关恢复原入口；运行中的协调器不会热读开关。开发/验证只写隔离目录，开关上线需单独部署。

## GPU 低占用与 CPU 接力

`asr.device_handoff.allow_shared_gpu=true` 时，支持 GPU 高吞吐、GPU 低占用和 GPU 超低占用。
`asr.cpu_fallback.enabled=false` 同时禁止中央队列的 CPU 准入和任务内部的 CPU 接力；
生产关闭共享 GPU 档。GPU 余量不足时释放模型、保留已保存窗口并切到 CPU；GPU 连续空闲并达到准入条件后，恢复后从断点继续。
配置载入任务后不热读；中央队列所属 webhook 需要重启后使用新的准入配置。
外部 GPU 占用达到 `gpu_util_pct` 或检测到配置中的游戏时，保留同一个 GPU 模型，
下一音频窗口改用 `gpu_throttle.low_impact.batch_size_s`（生产 30 秒），每窗完成后按
`gpu_throttle.low_impact.yield_s`（生产 0.2 秒）让出时间。音频覆盖窗口仍为 120 秒；
batch 变化不重载模型。小 batch 与让出时间降低占用，但不是显卡算力或帧率的硬限额。

超低占用档使用 `gpu_throttle.ultra_low_impact`，只在外部利用率、显存占比和剩余显存都处于安全边界时
继续处理；状态上报为 `gpu_ultra_low_impact`，批次和窗口耗时写入 `handoff_gpu_ultra_low_impact_*`。

外部占用连续达到 `shared_gpu_util_pct`（默认 90%）满 `gpu_busy_s`（默认 15 秒）后才
退回 CPU（若已禁用则等待）；显存安全余量不足仍立即中断当前未提交窗口。退回后按 `device_cooldown_s`
（默认 120 秒）冷却，冷却不会阻止 GPU 安全降档。重新进入 GPU 还必须连续观察
`idle_s`（生产 45 秒）的可用余量；低占用档回高吞吐也需要完整空闲观察期，防止
阈值附近反复重载。未知/失效采样不证明 GPU 可用。关闭此选项保持原两档策略。
共享 GPU 下仍独立应用说话人负载准入，游戏运行或积压时不启动可选 speaker。
日志策略版本为 9，增加 `cpu_fallback_enabled` 表明 CPU 回退是否获准，并记录超低占用档；
`performance_tier` 和实际 batch 记录本窗实际派发的档位。
`handoff_gpu_low_impact_*` / `handoff_gpu_throughput_*` 分别记录新增音频、窗口耗时和 batch，
超低占用档使用 `handoff_gpu_ultra_low_impact_*`，状态上报中的 `performance_tier` 为
`gpu_ultra_low_impact`。只有显式打开共享 GPU 档时才使用 30 秒 batch 和窗口间让出 1.0 秒；生产关闭该档，超过 GPU 忙阈值直接按 CPU fallback 处理。
写入 `.asr_meta.json`，供 Web 历史查看；旧 GPU 汇总不推断为具体档位。

## 按负载跳过说话人处理

`asr.speaker_processing` 控制可选说话人阶段的准入，生产使用：

```json
{ "mode": "auto", "max_pending_jobs": 3, "max_wait_s": 900 }
```

`auto` 遇到 CPU 降档、其他待处理 ASR 任务达到 3 个，或最老待处理任务等待至少
15 分钟时，本场不加载说话人模型、不做 probe/full 聚类和参考声纹匹配。只统计中央
ASR 队列的 `pending`，排除本场，后台 AI 任务和失败任务不算积压。任务启动时检查一次；
设备接力路线在最终说话人阶段开始前再检查实时资源及队列，GPU 外部繁忙或游戏运行也会跳过。
已跳过的任务本场不再补跑；下一个任务重新评估，压力消退后恢复原有 backend 的说话人设置。
不打断已开始的说话人阶段，文字转写、字幕时间轴和情感设置维持原契约。

`mode: "off"` 手动禁止可选说话人工作，`mode: "on"` 保留原配置行为；省略整个配置
也保持原行为，`on` 不强制打开 backend 原本关闭的 speaker。负载跳过优先于自动多人发现和
speaker-once 的完整处理请求。日志及 Paraformer `speaker_processing.load_policy` 保留
`resource_busy`、`queue_backlog`、`queue_wait` 或 `manual_off` 原因，状态为 `disabled`，
不把跳过误记为识别失败或单人结论。跳过的字幕仍可用于摘要，但没有新识别的说话人标签。

自动 MOSS 灰度也受此准入限制，压力大时使用原路由 backend。显式指定 MOSS 属于联合
转写模型选择，其内建说话人解码不能通过此开关关闭。转写速度与说话人耗时分别计算，
跳过后处理不能据此宣称文字转写倍速提高。

## MOSS 说话人灰度

生产设置 `asr.moss_rollout.enabled=true`、`ratio=0.2`、`eligibility="confirmed_multi"`、`room_ids=[]`，覆盖所有房间的已确认多人联动场次。只有转写前的 `participantDiscovery.mode="multi"` 且 `modeStatus="confirmed"` 才参与稳定哈希抽样；单播、未知、候选及仅有联动计划都跳过，仅开启 `enable_speaker` 或配置嘉宾名单也不会触发。确认可来自现有参与者发现流程的多帧现场证据或人工确认；这不等于声纹实名验证。没有确认依据时保留原后端，不先运行 MOSS 来决定是否运行 MOSS，也不追加整场 Paraformer 探测。此严格策略可能漏掉未被确认的真实联动。

对 `room_id|filename` 稳定哈希抽取约 20%，相同文件分组固定，并非每五场必有一场。符合条件的 Paraformer、SenseVoice、Fun-ASR-Nano 及其 vLLM 后端均可参与，失败回退至该任务原后端；显式 CLI 后端和一次性 Paraformer 说话人开关仍优先。`routingReason` 的命中记录包含 `eligibility=confirmed_multi`。`room_ids` 非空时是白名单。兼容的 `speaker_enabled` 策略会放宽到开启说话人处理或有多人线索的任务，生产当前不使用它。

灰度命中后，MOSS 负责整场**文字、独立分句、匿名说话人及时间轴**，保留同时说话的独立字幕行。仅把标签贴到 Paraformer 字幕上不能获得这种分句能力，独立 speaker sidecar 仍是另一条尚未实现的方案。模型为自回归联合转写，丢弃生成文字不会减少解码计算；官方 `Speaker-Only Transcription` 提示仍生成文字，只省略时间戳。不要通过缩小 token 上限截断输出来提速。

`moss.inference_backend` 可选 `transformers`（兼容默认）或 `vllm`。两者均使用同一本地模型，维持 300 秒窗口、20 秒重叠及原有跨窗重复语句关联。没有交界语句依据时使用新的匿名标签；整场匿名组数量不等于实际人数。普通 `.srt` 与 `.speaker.srt` 均保留重叠行，长场衔接及分离质量仍需抽查。

### 本机 vLLM 运行环境

使用独立 Linux GPU 容器，不修改 Windows 的 PyTorch/Transformers 环境。基础镜像固定为 vLLM 0.27.1 的 digest；官方基础镜像缺少音频解码依赖，因此必须使用仓库 Dockerfile 安装固定版本的 soundfile、PyAV、soxr：

```powershell
docker build --file src/scripts/python/moss-vllm.Dockerfile --tag danmaku-moss-vllm:0.27.1-audio src/scripts/python
docker image inspect --format '{{.Id}}' danmaku-moss-vllm:0.27.1-audio
```

将返回的不可变 `sha256:...` image ID 配入 `asr.moss.docker_image`；也支持仓库 digest，禁止用浮动 tag。生产任务只使用已安装镜像，不自动拉取或升级。设置 `inference_backend: "vllm"`、`managed_server: true`、本地 `model` 和持久化 `cache_dir`。模型目录以只读方式挂载，服务仅绑定随机的 `127.0.0.1` 端口。外置服务实验可用 `managed_server: false` 和 `base_url`，其生命周期由调用方负责。

受管服务按任务启动并复用所有窗口；`startup_timeout_s` 和 `request_timeout_s` 分别限制启动与单窗请求，`process_timeout_s` 也作为容器硬寿命，限制主进程异常退出后的占用。成功、异常均清理本任务自己的容器，且在 CAM++ 实名匹配前释放 MOSS 显存。不要把受管容器改成常驻，也不要删除其他任务的容器。

调用方沿用全局 ASR 锁。受管 MOSS 启动前通过已认证的本地接口退出空闲的 Paraformer 常驻 worker，避免其上一任务保留的 CUDA 分配与 vLLM 同时占用显存。队列下次按需重建该 worker；同一任务的失败回退在旧端口不可用时走原有单次 Python 路径。

服务为 BF16，单请求、2048 prefill token 分块。生产使用 12288 上下文和 1536 MiB 固定 KV 缓存，通用默认上下文为 16384；按真实的最多 300 秒输入进行多模态内存预估，不使用上游默认的 90 分钟假音频。可通过 `max_model_len` 调整上下文，通过 `kv_cache_memory_mb` 固定 KV 缓存；设置固定缓存后上游不再按 `gpu_memory_utilization` 推算 KV 容量。后者只是 vLLM 预算参数，不是整个系统的硬显存上限，CUDA Graph 和其他应用仍有额外占用。加载权重使用 eager 方式以减少 Windows 挂载目录上的随机读；编译缓存落在任务目录之外。启动时间和纯推理时间必须分别报告，短音频可能被启动成本主导。

本机 625 秒实际岁己录音通过 JS→Python→vLLM 三窗口→CAM++→JSON 解析完整验证：95 条字幕，推理 19.6 秒，声纹匹配 21.9 秒，服务启动 248.0 秒，调用总计 292.6 秒。缓存不消除每次启动的图捕获与预热开销；不能把纯推理加速比当成短任务的端到端加速比，也不能据此承诺整场耗时或说话人准确率。

### WSL2、UVA 与 V2 runner

vLLM 0.27.1 的 CUDA 平台提供官方开关 `VLLM_WSL2_ENABLE_PIN_MEMORY=1`；仅在 WSL2 内核至少为 4.19.121 时允许启用。受管服务对应 `wsl2_pin_memory: true`；`v2_model_runner: true` 对应 `VLLM_USE_V2_MODEL_RUNNER=1`。兼容模式可同时设为 false，继续用 V1 runner。

本机 WSL 2.4.13、内核 5.15.167.4 已满足版本条件；开启该开关后，已实测 pinned CPU tensor 的 GPU 映射读写通过，因此本次 UVA 报错不能解释成“WSL 不支持 UVA”或“必须升级 WSL”。不需要绕过上游检测，也未为此升级/重启 WSL。UVA 与完整 Unified Managed Memory 不同；NVIDIA 仍列出 WSL 的完整托管内存、并发 CPU/GPU 访问及 pinned 内存容量限制，不能把这个小缓冲测试外推为全部 UVM 功能可用。

依据：[固定版本 CUDA 平台实现](https://github.com/vllm-project/vllm/blob/v0.27.1/vllm/platforms/cuda.py)、[NVIDIA WSL 限制](https://docs.nvidia.com/cuda/wsl-user-guide/index.html#known-limitations-for-linux-cuda-applications)、[OpenMOSS 部署入口](https://github.com/OpenMOSS/MOSS-Transcribe-Diarize#quickstart)。

### 结果、身份及失败契约

vLLM 的非流式 `diarized_json` 不提供完整的停止原因/token 用量，不能可靠识别恰好在句末达到输出上限的情况。客户端使用流式 JSON 接口收集原始 `[start][Sxx]text[end]`，要求唯一正常停止、完整结束事件和明确 token 数；逐句完整解析时间戳，任何截断/流错误/无法解析的尾部都失败，绝不把不完整字幕静默写为成功。原始重叠区间不扁平化。每窗请求不自动重试，避免无声重复全量推理。

Python 的 stdout 专用于单个 JSON 结果，依赖导入及推理日志重定向到 stderr。此约束覆盖 FunASR 参考匹配的版本横幅；否则整场 MOSS 虽已完成，主进程仍会因 `funasr version:` 前缀解析失败而回退。`.asr_meta.json` 保存实际 `backend`、`inferenceBackend`、阶段耗时、实际模型及路由原因；灰度失败只回退该任务原先解析出的后端与模型覆盖，不会一律改为 Paraformer。显式指定 MOSS 的失败仍显式报错。

实名继续沿用 `row_verified` 与原后端全量 `speaker_references`。MOSS 转写后释放模型，再用 CAM++ 对至少 2 秒且无其他字幕行重叠的语句逐句验证；同一匿名组中的姓名至少有两条独立语句通过阈值才落名，绝不按整个匿名组传播身份。短句、重叠语音、无参考及局部证据不足保留 `Sxx`，不会据此确认真实参与者。证据 sidecar 保留逐句阈值、分数、匿名组和拒识状态；参考模型失败时保留转写并标记 `referenceIdentity.status=unavailable`。

模型目录使用 Hugging Face revision `e8681d68e7042738ffca8ac8212bc8fcb1131ab8`。原生 Transformers 实验入口仍需固定 helper：

```powershell
python -m pip install -r src/scripts/python/requirements-moss.txt
```

Windows 侧需要 requests、FFmpeg/FFprobe；CAM++ 实名匹配继续使用现有 FunASR 环境。具体部署值以 `config/production.json` 为准。已有字幕不因灰度配置变化而重写，正在运行的旧 Python 子进程也不受源码更新影响。

## 默认 Paraformer 与显式 Whisper

### 直播中的 CPU 增量转写

`asr.live` 是独立的显式房间白名单，不继承所有录播房间。默认关闭；当前生产试用仅配置岁己
`25788785` 的实时录播目录。`room_ids` 和 `room_roots` 必须同时匹配，运行器目前只接受一个
房间。启动命令为 `node dist/tools/live-asr/runLiveAsr.js`，PM2 名称 `sui-live-asr`。
`python_executable` 可显式选择现有 FunASR 环境；不配置时使用 Paraformer 的 Python 或 PATH。

运行器只检查配置根目录和最近两个日期目录内、最近 90 秒仍更新的原始录像，忽略归档、bak、
合并视频和其他房间。全局只有一个串行 CPU worker，使用 FP32 默认 Paraformer、VAD 和标点，
两个推理线程、低进程优先级及现有 EcoQoS/E 核偏好；实时进程禁用 CUDA。没有活跃文件后
120 秒退出模型进程释放内存。这是限线程方案，不是整机 CPU 百分比硬配额。

每次从已落盘的音频位置取约 60 秒，保留录像写入端 3 秒余量。VAD 选择靠近末尾、有至少
0.6 秒后续静音的语音结束位置；例如本次覆盖到第 57 秒，下次从第 57 秒继续。没有停顿时
延长至最多 120 秒，再以长度上限切开；纯静音也记录覆盖。初次接入正在直播的长录像会从
开头补齐，积压期间近期字幕可能尚不可查。模型只有空闲时释放，不每分钟重新加载。

`<base>.live-asr.json` v1 保存房间、模型配方、源文件大小/创建时间/固定媒体采样哈希以及
不重叠的转写窗口；窗口内的 FunASR 时间戳仍为毫秒，外部 start/end 为源时间轴秒。
`spec.audio_timeline=media_pts_v1` 要求 FFmpeg 按媒体 PTS 补齐音频时间戳间隙；下播复用时
说话人和情感也读取同样对齐的音频，不能把缺包后的连续 PCM 时长当成录像时间轴。
每批原子保存。`<base>.live.srt` 是可变的直播查询字幕，不能作为普通 `<base>.srt` 冒充完整
下播产物；历史向量索引不收录它，直播问题的有界文件搜索可读取它，正式字幕存在时优先正式版。
状态在 `data/runtime/live-asr/status.json`；错误不推进位置，重启按缓存恢复。

`FileMerger` 在备份原片段前，按实际片段时长和同一补黑间隙规则建立合并录像的缓存。时间轴
差异超过 0.25 秒、模型/房间/媒体指纹不匹配时拒绝复用。下播 Paraformer 读取匹配缓存，只用
CPU 补齐未覆盖区间和尾段；复用窗口不再转写，然后执行既有说话人、声纹、情感、字幕校正及
sidecar 输出。说话人和情感仍遵循原设备配置。`live_asr_reused_audio_s`、
`live_asr_missing_audio_s`、`live_asr_completion_s` 记录在 ASR timings 中。已有缓存无需实时
worker 在线才能读取；缓存无效或缺失则回退原转写流程，不能跳过缺失音频。
显式指定其他后端、微调模型或命中既有 MOSS 多人灰度的任务仍走其原模型；不同模型的缓存
不能混用。这些特殊任务可能重新转写，实时开关不覆盖已有模型路由授权。

同模型 CPU/GPU 通常接近，但短窗 VAD 边界、标点上下文及浮点计算可能改变文字；不能承诺与
整场 GPU 字幕逐字一致。关闭 `asr.live.enabled` 并停止 `sui-live-asr` 即可回退，已有正式字幕
不受影响。服务编译产物部署后须刷新 webhook 进程，合并缓存钩子才会加载；新增 worker 的
启用和生产配置修改属于部署操作，不属于普通验证。

### GPU 繁忙时的 CPU 队列处理

`asr.cpu_fallback` 默认配置仍是关闭，当前生产已开启，`min_available_memory_gb: 10` 作为 CPU 模型入场门槛。
中央 summary 队列检测到游戏保护或既有 GPU 使用率/显存阈值繁忙时，对 CPU 支持的
Paraformer/SenseVoice 任务改用一次性 CPU 子进程；保持单个队列 ASR 槽位、原模型、说话人
及后处理要求，停止 GPU 常驻 worker。CPU ASR 与岁己实时 worker 可各运行一个，内存门槛
检查的是启动当时的剩余物理内存，并非硬内存上限。

CPU 子进程禁用 CUDA，主模型/VAD/标点/说话人/情感使用 CPU、4 个推理线程、1 个 interop 线程、低优先级和
EcoQoS/E 核偏好。该进程不再等待游戏退出，也不申请 GPU 资源声明，保留 CPU 忙碌节流。
ASR 输出的 `timings.cpu_fallback: 1` 标记这一路径；无需更换模型或让用户重排任务。
设备在任务开始时确定，正在 CUDA 上执行的任务继续原有 GPU 节流，不中途搬迁权重。

Whisper、Nano/vLLM、MOSS 等不在此 CPU 回退范围，保留原准入策略。MOSS 灰度桶按同一
文件名/房间计算；即使多人证据尚未收集，也预留可能命中 GPU 模型的桶，不静默更换模型。
剩余内存不足时也保留原等待/节流。回退失败沿用既有队列错误处理，不能把未完成任务记为完成。
关闭 `asr.cpu_fallback.enabled` 并部署/重启 webhook 即恢复原准入；不影响实时 ASR 开关。

当前默认配置的核心形状：

```json
{
  "asr": {
    "default_backend": "paraformer"
  }
}
```

命令行显式指定：

```powershell
node src/scripts/enhanced_auto_summary.js "D:/path/to/video.flv" --asr-backend paraformer
node src/scripts/enhanced_auto_summary.js "D:/path/to/video.flv" --asr-backend whisper
```

Whisper 仍调用 `src/scripts/python/batch_whisper.py`，保留原有 GPU 等待、重试和 SRT 生成逻辑。主程序会把生成的 SRT 解析为统一 ASR 结果，再走统一字幕 normalize/write 流程。

## 安装 SenseVoice/FunASR

最小依赖：

```bash
pip install -r src/scripts/python/requirements-sensevoice.txt
```

共享环境固定使用 `funasr==1.5.0`。已满足运行依赖的旧环境可用
`python -m pip install --no-deps funasr==1.5.0` 单独更新工具包，保留现有 PyTorch、
CUDA 和 NumPy 版本。已有 Python 进程会继续使用已导入的代码，让任务自然结束，
由新进程加载。更新后验证本地 Paraformer、VAD、标点、说话人和情感模型的重复调用，
并检查 CPU 直播转写与 GPU 离线转写的设备配置。

1.5.0 的 FSMN-VAD 在动态静音模式下，按当前语音段的时长逐帧选择停顿阈值。
即使 `paraformer-zh` 权重相同，分段变化也可能改变转写。排查漏词时先按
`.live-asr.json` 的原始窗口回放，再用相同 PCM 交换新旧 VAD 区间做对照。
单独截短音频会改变上下文。已有实时缓存和 SRT 不会因更新工具包而自动重算，
复用旧缓存的耗时也不能代表新版从头推理的速度。

RTX 5080 / Blackwell 需要支持 `sm_120` 的 PyTorch CUDA wheel。当前验证可用的是官方 `cu128`：

```bash
pip install --upgrade --force-reinstall torch==2.11.0+cu128 torchaudio==2.11.0+cu128 torchvision==0.26.0+cu128 --index-url https://download.pytorch.org/whl/cu128
pip install "numpy<2.4,>=2.2"
```

如果使用 CUDA，请确认当前 Python 环境里的 PyTorch 能识别 GPU：

```bash
python -c "import torch; print(torch.__version__, torch.version.cuda); print(torch.cuda.get_device_name(0)); print(torch.cuda.get_arch_list())"
```

RTX 5080 正常时，`get_arch_list()` 应包含 `sm_120`。

首次运行会下载模型，网络或 ModelScope 缓存异常会导致第一次失败。可以先用一小段音频测试。

## 启用 SenseVoice（显式关闭 speaker 的最小示例）

下面用于展示一个主动关闭 speaker 的独立 SenseVoice 配置。若省略 `spk_model` / `enable_speaker`，脚本侧 `DEFAULT_ASR_CONFIG` 当前会补入 `"cam++"` / `true`；最终值必须检查 live config 与默认合并结果。

```json
{
  "asr": {
    "default_backend": "sensevoice",
    "sensevoice": {
      "model": "iic/SenseVoiceSmall",
      "vad_model": "fsmn-vad",
      "punc_model": "ct-punc",
      "spk_model": null,
      "language": "auto",
      "device": "cuda",
      "use_itn": true,
      "max_vad_segment_s": 8,
      "inference_batch_size": 8,
      "merge_length_s": 8,
      "enable_speaker": false,
      "preset_spk_num": null,
      "speaker_merge_threshold": 0.78
    }
  }
}
```

临时指定：

```bash
node src/scripts/enhanced_auto_summary.js --asr-backend sensevoice "D:/path/to/video.flv"
```

SenseVoice 通过 `src/scripts/python/sensevoice_transcribe.py` 子进程运行，主程序通过 JSON stdin/stdout 通信。

从 2026-09-06 起，SenseVoice 的 `inference_batch_size` 默认是 8，表示真正送入模型的最大音频段数。每批还受 `batch_size_s` 和 GPU 压力限制，按最长段乘段数限制 padding 占用；每个输出仍使用对应输入的时间区间。批量调用失败或结果数量/格式不匹配时，当前请求自动退回逐段处理。需要原来的逐段行为时设为 `1`。`timings` 中的 `sensevoice_batch_calls`、`sensevoice_single_calls`、`sensevoice_batch_fallbacks` 可用于核查实际执行路径。

批量计算不承诺逐字与单段计算一致；参考集 CER 相同也不能证明长录播的文字和事件完全一致。上线前应使用独立录播比较文字、时间轴、speaker 和情感结果。

`scripts/benchmark_asr_optimizations.py` 可比较批量 SenseVoice 和常驻 Paraformer 的参考缓存；通过 `--sensevoice-audio`、`--paraformer-audio`、可选 `--reference-manifest` 指定输入，并用 `--output-dir temp/<日期>-<任务>/asr-benchmark` 保存结果。该工具采用固定的对照配置和房间选择，运行前应核对与素材的匹配关系；单次日志、指纹和结果报告不提交到 `docs/`。

### 中文疑句的局部复听

中文切片的疑句复听优先使用已配置的 FunASR-family 模型。先区分项目的字幕分段路径与
[SenseVoice 官方示例](https://github.com/QwenAudio/SenseVoice)：项目会在 VAD 合并后通过
`max_vad_segment_s` 和 `asr_max_segment_s` 再限制转写块，后者未配置时默认8秒。
因此只增大 `merge_length_s` 不等于改用了官方长语音调用方式。

短音频严格控制在30秒以内时，可以不加载VAD，让完整问答进入一次推理：

```python
from funasr import AutoModel
from funasr.utils.postprocess_utils import rich_transcription_postprocess

model = AutoModel(model="iic/SenseVoiceSmall", device="cpu", ncpu=2, disable_update=True)
result = model.generate(
    input="under_30s.wav", cache={}, language="zh", use_itn=False, batch_size=1,
)
print(rich_transcription_postprocess(result[0]["text"]))
```

这是独立转写示例，不触发选材、通知或上传。使用匹配本地CUDA环境且当前负载允许的GPU时，
可换用 `device="cuda:0"`。`ncpu` 应显式传入：FunASR模型构造会设置PyTorch线程数，
不能仅凭构造前的 `torch.set_num_threads` 判断整个流程的实际线程上限。
使用安装包已注册的SenseVoice实现时无需指定 `remote_code`；如按官方仓库示例加载自定义实现，
必须给出真实存在的 `model.py` 路径，并记录实际加载的实现，不能混淆两种来源。

较长音频的官方VAD配方为构造时 `vad_model="fsmn-vad"`、
`vad_kwargs={"max_single_segment_time": 30000}`，推理时
`cache={}`、`language="auto"`、`use_itn=True`、`batch_size_s=60`、
`merge_vad=True`、`merge_length_s=15`。合并参数不是强行切成15秒；实际VAD边界要检查输出。
短窗起止位置也会改变识别，不能认为多给上下文必然更准确。

局部复听保留原始模型输出、音频哈希与源时间区间；不提供希望模型听到的答案。
ITN开关用于对照，不保证关闭后每个口吃或改口都更准确。
只有整段文本、没有可靠词级时间戳时，将结果作为补充证据，不自动覆盖原SRT或重分配说话人。
SenseVoice的情绪/声音事件标签不是speaker身份；匿名speaker需要单独的CAM++等模型，
真人姓名仍需声纹参考或独立身份线索。

复听的验收应同时记录转写内容、切块边界和剩余歧义。不同ASR对同一段音频给出相近字词，
不等于独立证实同一种语义；更多上下文或不同ITN设置也不保证能恢复口吃、否定或自我修正。
不要提供希望听到的答案，也不要把重复推理的一致性当作人工听审或独立标注。
比较耗时时分开模型加载、标点加载与实际推理，并核实构造后的线程数；
旧流程的冷启动总时长不能直接与已加载模型的一次推理比较。记录局部有效结果，但不足以推广时保持原生产配置。

## 启用 Fun-ASR-Nano

这个 backend 适合做热词验证，因为官方模型代码明确支持 `hotwords=["..."]`，热词会直接进入 prompt。

```json
{
  "asr": {
    "default_backend": "fun_asr_nano",
    "fun_asr_nano": {
      "model": "FunAudioLLM/Fun-ASR-Nano-2512",
      "vad_model": "fsmn-vad",
      "punc_model": null,
      "spk_model": null,
      "language": "中文",
      "device": "cuda",
      "use_itn": true,
      "max_vad_segment_s": 8,
      "merge_length_s": 8,
      "enable_speaker": false,
      "preset_spk_num": null,
      "speaker_merge_threshold": 0.78
    }
  }
}
```

临时指定：

```bash
node src/scripts/enhanced_auto_summary.js --asr-backend fun_asr_nano "D:/path/to/video.flv"
```

Fun-ASR-Nano 走同一个 `src/scripts/python/sensevoice_transcribe.py` 入口，但会按 `backend=fun_asr_nano` 切到 `hotwords` 列表接口。

## Paraformer + post-ASR CAM++

当前推荐生产路线是两阶段 pipeline：

1. `sensevoice_paraformer.py::transcribe_paraformer_builtin` 构造 Paraformer + FSMN-VAD + punctuation 的主 `AutoModel`，故意不把 `spk_model` 放入主 `generate()`。
2. 主 pipeline 先完整生成文本、时间戳和 `sentence_info`。
3. 启用 speaker 时，单独缓存的 CAM++ 模型再调用 `sensevoice_speaker.py::run_adaptive_speaker_engine`，把时间线标签投影回句子和切分后的字幕。

因此正常运行时，主 Paraformer timing 中内建 `spk` 应为 `0.000s`，自适应 speaker 的 probe/full/reference timing 会在后续阶段单独记录。

```powershell
node src/scripts/enhanced_auto_summary.js "D:/path/to/video.flv" --asr-backend paraformer
```

当前生产要点：

- `default_backend: "paraformer"`。
- `enable_speaker: true`、`speaker_detection_mode: "auto"`；普通单人直播先做低成本 probe，不再默认完整跑 CAM++ 聚类。
- `vad_max_single_segment_time_ms: 60000` 交给 FunASR 内建 VAD，避免 8 秒手动切片切断词和句子上下文。
- `batch_size_s` 是动态批次允许容纳的总音频秒数；`batch_size_threshold_s` 会把超长 VAD 段降为单条，控制显存峰值。
- `vad_device: "cpu"` 只把 FSMN-VAD 放在 CPU；Paraformer 和标点仍在主 CUDA device，CAM++ 是独立模型。
- 当前 JS adapter 不向 Paraformer `generate()` 传入 `hotword`；配置词条由 `phoneme_correction` 和统一 corrections 处理。Fun-ASR-Nano / vLLM 路径当前才会在推理时传入 `hotwords`。

中央 Mikufans 队列会启动一个仅监听 `127.0.0.1`、带随机令牌的 Paraformer 常驻 worker。连续任务复用主模型、标点和独立 CAM++ cache；队列暂时清空时按 `asr.paraformer.persistent_worker.idle_timeout_s`（默认/生产 600 秒）保留队列和模型，空闲超时后才释放显存。新任务入队会立即唤醒等待中的队列循环并复用原 worker。显式停止、异常退出、受管 MOSS GPU handoff 和资源保护仍会主动终止 worker。单独运行 `enhanced_auto_summary.js` 时会先尝试 worker，连接不可用则回退到一次性 Python 进程。

启用 `asr.device_handoff` 的接力路线也通过同一个常驻 worker 管理独立模型进程，
每次只允许一个协调器租用。协调器仍独立持有断点、资源采样和进度输出；中断窗口、
客户端断开或推理失败会终止所租进程，已提交断点保留，不重用不完整状态。
成功转写后，只在只读队列快照仍有另一场 pending/processing 任务时保留主模型/VAD/标点权重；
后处理前把权重移到 RAM，为说话人/情绪阶段腾出显存。下一场通过 GPU 准入后移回，
只复用配置兼容的模型，重新初始化该场 payload、字幕与资源租约。说话人策略不变。
队列清空、内存/显存压力、快照/采样失败或空闲超过 120 秒会释放；没有队列连接的
独立运行仍使用一次性进程。空闲回收不负责入队、调度或队列状态变更。

`[[ASR_HANDOFF_STATUS]].policy_version=8` 标记此版本；日志 `ASR 接力模型复用`
包含模型 PID 与跨任务命中。`timings.handoff_cross_job_cache_hits` 是跨任务命中次数，
`handoff_model_load_s` 记录冷加载，`handoff_model_restore_s` 记录 RAM→GPU 恢复，
`handoff_model_park_s` 记录后处理前的权重卸载，`handoff_model_retained` 表示该场
进入后处理时是否保留权重。恢复搬运不能当成零开销，也不能用缓存命中宣称 ASR 达到 100×。

常驻 worker 现在也复用参考声纹 prototypes，`timings.reference_cache_hit=1` 表示本次命中。缓存只保留最近一组，绑定实际 speaker 模型实例、device、参考配置、所有参考文件的 SHA-256 内容摘要和提取/prototype 参数。修改参考内容（即使大小与 mtime 未变）、名字、state、截取区间或相关参数后会重建；失败、不完整嵌入或提取过程中被替换的参考不会缓存。匹配阈值变化不需要重新提取声纹。worker 释放时一并清空，不写持久化 embedding 文件。

### Adaptive speaker 状态机

当前 FunASR-family 路径最终复用 `run_adaptive_speaker_engine` 的 probe/full 聚类决策。各 backend 的模型加载、speech interval 构造、结果投影和错误处理仍分别位于 `sensevoice_paraformer.py`、`sensevoice_pipeline.py` 和 vLLM worker；backend integration 任务必须继续检查对应适配层。

`auto` 模式遵守这些稳定规则：

1. 以 FSMN-VAD speech intervals 为外层语音区间，再使用 Paraformer 最终字幕/字符时间戳作为区间内边界，生成按时间排列、互不重叠的真实候选句段。正常句段保留原边界；只有超过 `speaker_max_segment_s` 的异常长段才做兜底拆分，因此这里不是固定 2 秒或 4 秒滑窗。
2. probe 在**累计有效语音时长**上做确定性分位采样，而不是按录播墙钟时间随机抽样。`speaker_probe_max_chunks=256` 是最多均匀抽取 256 个真实候选句段，不是把整场切成 256 段，也不是固定时长。
3. 对同一批 probe embeddings 用主阈值和确认阈值各聚类一次；不传 `preset_spk_num`，避免用预设人数充当答案。
4. 结果为 `single`、`multiple` 或 `inconclusive`。只有满足最小有效 chunk、语音时长和双阈值稳定性的可信 `single` 会设置 `status=skipped_single_speaker` 并跳过完整处理。
5. `multiple` 和 `inconclusive` 都进入完整处理；probe 报错时默认 `speaker_probe_fail_open=true`，同样进入完整处理，宁可多算也不把未知误判成单人。
6. 稳定的多人 probe 可将受支持的探测簇作为固定 K 初值，并在全量 embeddings 上迭代更新中心；probe embeddings 会被复用，只计算剩余句段。证据不足时仍回退到完整聚类。
7. reference prototypes 仅在完整聚类后需要实名匹配时延迟加载。同一主播可登记多个 `state`，各状态先独立过滤离群样本并构建一个或多个受支持原型，最终由同一主播名共同参与匹配。
8. 完整成功为 `status=full_completed`。speaker 阶段失败返回空 speaker timeline 与 `status=failed`，但保留已经完成的 ASR 文本。

`always` 模式跳过 probe，直接完整聚类和 reference matching；speaker-once 请求会强制使用该模式。所有任务都让当前 backend 配置的完整参考库参与竞争，planned roster 只保留为预期参与者和回归评估元数据，不过滤参考库，也不把房主设为唯一可接受实名。cluster 和逐句匹配必须同时满足绝对分数、runner-up margin、最小重复支持数及支持率；证据不足时保留匿名 `SPEAKER_nn`，不会硬套成 roster、房主或最接近的已知主播。

启用了 `preferSpeakerReviewSrtWhenMultipleSpeakers` 的房间，只要最终字幕中出现至少两个不同的有效 speaker label，就把 `.speaker.srt` 交给 fusion summary 和晚安生成。匿名 `SPEAKER_nn` 也算独立说话人，因此“房主 + 未实名嘉宾”的自我介绍会以不同标签进入 AI；这不会把匿名标签加入实际出声主播名单，也不会触发多参考图。

关键 `speaker_processing` 字段：

- `mode`、`status`、`decision`、`reason`、`full_run`
- probe sampled/valid chunk 数、sampled speech、检测/支持 cluster 数
- `probe_embeddings_reused`
- `speaker_processing.timings` 中的 probe/full embedding、clustering、reference matching、reference embedding 和 `total_s`

ASR 结果顶层 `timings.postprocess_s` 是统一字幕后处理阶段，不属于 `speaker_processing.timings`。

真实 vLLM adaptive speaker 路径目前仍未在本机完成端到端实测；代码与错误路径可测试，但不要把它写成已验证的运行能力。

### 按活动录制时间预约多视角

活动有多个房主，可能分段录制或断线重连时，可用 [录播活动配置](post-stream-residual-audit.md#多视角录播活动)
绑定同一组房间。在生产环境用以下命令逐房预检，默认的 `status` 仍只查看一次性开关。

```powershell
$env:NODE_ENV = 'production'
npm run asr:speaker-once -- events
npm run asr:speaker-once -- events <房间号> --json
```

`recordingEvents[].speakerReferenceManifest` 指向本机 UTF-8 JSON 数组。每项使用
`role_id`（主播注册表键）、`speaker`（注册表显示名）、`audio_path`（项目相对路径或绝对路径）、
`sha256`（音频文件摘要）及常规参考参数。预检核对名单、重复路径、文件内容和房主身份。
请在目标机器上准备音频和清单，避免把大文件或只在一台机器存在的声音样本提交到 Git。

临时缺席时，可在同一活动的 `excludedSpeakerRoomIds` 中列出缺席房间号（字符串数组）。
该房间恢复日常识别，其余视角同时排除缺席者的活动和日常声纹。原清单、其他场次、
切片、晚安及录像保留策略不变。

每份符合时段的录播按本房房主和其他房间嘉宾重建名单，强制 Paraformer + CAM++ 全程识别，
使用逐句证据及说话人字幕。活动样本仅对该文件替换同一人的日常参考，其他人的参考仍参与比较。
`preserve_exemplars` 模式每人提供 2 至 24 个独立样本，每条 `max_chunks: 1`。
未达阈值时保留匿名标签。候选录播在
ASR 前还没有可校验的游戏梗概，所以说话人处理覆盖预约窗口中的所有本组录播。
队列积压不会关闭这类任务的识别，全局显式 `off` 仍有效。清单损坏会记录警告并退回日常路由。
每个视角独立识别；多机位时钟同步、音轨合并和跨视角剪辑仍需单独复核。

### 下一场直播强制完整说话人识别

生产普通任务使用 adaptive `auto`。发现明确多人联动时，可以按房间号或 `ai.streamerRegistry` 中的主播名，为该直播间下一个尚未开始的 ASR 任务强制 `always` 完整处理：

```powershell
npm run asr:speaker-once -- enable "栞栞" --requested-by openclaw --reason "多人联动"
npm run asr:speaker-once -- enable "栞栞" --start-at "2026-07-16T20:00:00+08:00" --window-hours 24 --requested-by openclaw --reason "多人联动预告"
npm run asr:speaker-once -- status
npm run asr:speaker-once -- cancel "栞栞" --requested-by openclaw
```

不带时间时，请求默认 24 小时过期，也可以用 `--expires-hours 48` 修改。带 `--start-at` 时，匹配直播结束入队时间位于 `--start-at` 起 `--window-hours`（默认 24）小时内的第一场直播；窗口前结束的直播不会消耗请求，窗口内入队但因队列积压而较晚执行的任务仍能正确匹配。任务执行前会认领请求并把结果固化到队列任务；本场强制使用 Paraformer + CAM++、`speaker_detection_mode=always`，标点保持开启，完成后后续任务恢复全局 `auto`。已经开始 ASR 的任务不能中途切换。

运行时状态保存在忽略版本控制的 `data/runtime/asr-speaker-once.json`。应通过上述 CLI 操作，不要为单场任务编辑生产配置或重启服务。

Paraformer/SenseVoice/Nano 任务会在日志和同名 `.asr_meta.json` 中记录可用的模型、VAD、ASR、标点和 adaptive speaker 状态/耗时，慢 ASR 企微提醒也会附带解析到的分项。Whisper 不提供同等阶段 timing；若已有 `.srt` 被复用，主流程会跳过 ASR，也不会为这次复用新写完整 ASR metadata。reference matching 按完整聚类抽样批量计算，不为几千句字幕逐句调用 CAM++。

## 启用 Fun-ASR-Nano vLLM

FunASR 官方 vLLM 文档推荐 `AutoModelVLLM` 做批量推理，也支持 `hotwords=["张三", "北京"]`。本项目使用同包内的 `FunASRNanoVLLMPipeline` 完成转写，但显式关闭其内建 speaker 返回，再调用共享的 post-ASR adaptive CAM++ engine；输出仍转换成统一 ASR JSON。

参考：

- FunASR vLLM guide: https://github.com/modelscope/FunASR/blob/main/docs/vllm_guide.md
- FunASR overview: https://funasr.com/en/
- vLLM GPU install: https://docs.vllm.ai/en/latest/getting_started/installation/gpu/

```json
{
  "asr": {
    "default_backend": "fun_asr_nano_vllm",
    "fun_asr_nano_vllm": {
      "model": "FunAudioLLM/Fun-ASR-Nano-2512",
      "vad_model": "fsmn-vad",
      "spk_model": "cam++",
      "language": "中文",
      "device": "cuda",
      "python_executable": null,
      "python_args": [],
      "use_itn": true,
      "enable_speaker": true,
      "hub": "ms",
      "dtype": "bf16",
      "tensor_parallel_size": 1,
      "gpu_memory_utilization": 0.8,
      "max_model_len": 4096,
      "batch_size_s": 300
    }
  }
}
```

临时指定：

```bash
node src/scripts/enhanced_auto_summary.js --asr-backend fun_asr_nano_vllm "D:/path/to/video.flv"
```

当前本机 Python 环境已安装 `funasr`，但尚未安装 `vllm`。使用该 backend 时，如果缺少 `vllm`，脚本会明确报错并建议先切回 `fun_asr_nano` 或 `sensevoice`。安装 vLLM 前要确认它和当前 PyTorch/CUDA 版本匹配。

环境检查：

```bash
npm run asr:vllm-doctor
```

需要机器可读 JSON 时，建议直接调用 node 入口，避免 npm run 的横幅混入 stdout：

```bash
node src/scripts/asr/asr_vllm_doctor.js --json
```

vLLM 官方文档明确说明不原生支持 Windows，Windows 上建议使用 WSL / Linux 环境或社区 fork。当前 Windows / Python 3.12 环境下，`pip install --dry-run "vllm>=0.12.0"` 可以解析到 `vllm-0.22.0.tar.gz`，但不是现成已安装包；真实安装可能需要本机源码构建。若 doctor 显示 `vllm` 缺失，`fun_asr_nano_vllm` backend 和 vLLM 队列 worker 都会保留清晰失败，不会静默 fallback。

本机实测补充：

- `python -m pip install --dry-run --only-binary=:all: vllm==0.22.0` 找不到 `cp312-win_amd64` wheel。
- `ubuntu2204.exe install --root` 失败 `0x80370114`。
- Docker Desktop 日志显示 `Virtual Machine Platform not enabled`。
- 因此当前不能在非管理员 shell 内完成 vLLM 安装；需要先以管理员启用 Windows WSL/VMP 功能并重启。

已提供安装脚本：

```powershell
# 1. 管理员 PowerShell 执行，然后重启 Windows
powershell -ExecutionPolicy Bypass -File tools/setup_vllm_wsl.ps1 -EnableWindowsFeatures

# 2. 重启后在普通 PowerShell 继续
powershell -ExecutionPolicy Bypass -File tools/setup_vllm_wsl.ps1 -InstallDistro -InstallPythonEnv -WriteConfigSnippet
```

第二步会注册 `Ubuntu-22.04`，在 WSL 内创建 `/opt/asr-vllm`，安装 `vllm/funasr/modelscope`，并写出 `tmp/asr-vllm-wsl-config-snippet.json`。

如果要把 vLLM 放在独立环境里，可以只给 vLLM backend 指定 Python，不影响 SenseVoiceSmall：

```json
{
  "asr": {
    "fun_asr_nano_vllm": {
      "python_executable": "D:/venvs/asr-vllm/Scripts/python.exe",
      "python_args": [],
      "python_path_map": []
    }
  }
}
```

也可以临时用环境变量覆盖：

```powershell
$env:ASR_PYTHON = 'D:\venvs\asr-vllm\Scripts\python.exe'
npm run asr:vllm-doctor
```

如果使用 WSL/Linux Python，需要同时把 Windows 路径映射到 Linux 挂载路径：

```json
{
  "asr": {
    "fun_asr_nano_vllm": {
      "python_executable": "wsl.exe",
      "python_args": ["python3"],
      "python_path_map": [
        { "from": "D:/", "to": "/mnt/d/" },
        { "from": "C:/Users/yuiffy", "to": "/mnt/c/Users/yuiffy" }
      ]
    }
  }
}
```

`python_path_map` 会应用到 Python 脚本路径、`audio_path`、`speaker_references[].audio_path` 等路径字段。

## 按主播或房间灰度

```json
{
  "asr": {
    "default_backend": "paraformer",
    "routing": [
      {
        "match": { "room_id": "23222837" },
        "backend": "sensevoice"
      },
      {
        "match": { "streamer_name": "岁己SUI" },
        "backend": "sensevoice"
      }
    ]
  }
}
```

优先级：

```text
--asr-backend > asr.routing > asr.default_backend
```

日志会打印本次选择的 backend 和原因。backend 名称写错或 routing 配置不完整时会直接报错，不会静默 fallback。

## 自动字幕预校对

新录播可以在统一 corrections 之后、写出 SRT 之前执行 `subtitleProofreading`。
默认配置和生产配置对岁己、栞栞和弥月房间开启，不改变主 ASR backend，也不改写已经存在、
排队或已投稿的 SRT/视频。普通 SRT 与 speaker SRT 走相同的文字预校对，时间轴和
speaker 标签不由此阶段重新分配。

```json
{
  "asr": {
    "subtitleProofreading": {
      "enabled": true,
      "roomIds": ["25788785", "26966466", "30655190"],
      "contextSeconds": 20,
      "maxContextChars": 400
    }
  }
}
```

实现为 `src/scripts/asr/subtitle_proofreading.js`，维护词表为同目录的
`subtitle_lexicon.json`。主录播处理器传入已经匹配的 XML，vLLM 队列也接入同一层。
独立调用 `writeSrt` 时须显式传入经 `loadProofreadingContext` 构造的 `proofreading`
选项；未传入或关闭时保持原行为。手工候选修订不会再次触发自动改词。

- **稳定词限定上下文**：例如完整的栞栞/病院坂 ASR 变体、WorkBuddy、galgame、
  机械盘和常用感叹句。除极窄的固定词形外，需要近邻语境；默认前后20秒、每侧
  最多400字符，少量规则使用30秒。跨很久的另一段谈话不算支持。正反例均须维护。
- **SC 作为独立文字来源**：使用 XML 解析器单独读取 `sc`，不插入普通弹幕数组，
  不改变已有 D-ID。只使用90秒内、字幕发生前、唯一匹配的 SC。已审核 alias 还需
  左右各至少4个不变字符的锚点才自动应用；存在另一条支持原拼法的 SC 时不改。
  仅单侧锚点支持或同时有多处错误时，显示 SC 原文供比较，不强行修成整条 SC。
- **歧义词只建议**：如“小菜/小蔡”“大人”“砍小丽”，不能通过本次案例生成不受限的
  全局替换，更不能把 `爸爸 -> 妈妈` 或 `升级 -> 岁己` 变成裸词规则。
- **称呼限定局部实名语境**：岁己、栞栞、弥月三个房间均包含两人的规则，覆盖各自直播间。
  “小明／小迷”仅在前后20秒内有弥月、老弥、小弥、Mizuki 等规范线索时改为“小弥”；
  “小刊”仅在附近有栞栞、小栞、Shiori、獭獭栞时规范为“小栞”；“小康 → 小栞”已由用户
  明确确认为米岁栞三个房间的称呼替换，不再要求附近重复出现规范姓名，仍保留普通词及同名排除项。
  同样的规范姓名线索下
  “康康”规范为“栞栞”，但保留“让我康康／给我康康／你康康／来康康”等看看的网络用语、
  “康康视频／照片／图片／效果”等表达及明确另一个康康的语境。
  “签签”和“小看”不自动替换，也不提供替换建议。保留“小迷糊／小迷妹／小迷弟／小迷宫／
  小迷你／小迷茫／小迷惑／小迷恋”“小康社会／奔小康”等普通词、明确另一个小明或小迷
  及否认身份的语境；这些排除项同时阻止自动改写与复核建议。
  排除项在整个局部窗口内保守阻止改写；不能消除所有同名歧义。
  除上述用户确认的“小康”称呼规则外，缺乏实名线索的别名只进入分组复核，
  不用直播、主播或房主姓名作为另一人的身份证据。
  这些是文本规范化规则，不是声纹实名验证；支持词取自本轮改写前输入，不靠规则输出互相佐证。
- **复核按问题分组**：同一疑词列出所有出现位置；长段粘连拉丁文字作为可能的外语
  音频提示，整组保留所有位置，并生成不超过30秒的局部核对窗口。它不是可靠的
  语言识别器，不保证发现中文形式的外语幻觉，也不把零条提示等同于字幕准确。

`.asr_evidence.json` 继续绑定最终 SRT 哈希，并保留 `recognizedText`、原始 ASR span、
规则 ID、改前改后文字和 SC 的时间/内容/XML 哈希。自动修字记录保存在各行
`asr.proofreading` 中。人物与关键词复核能看到自动规范化记录，但这些记录不等于
人工真值、实名声纹或新的用户确认事实。自有直播成片元数据的 `subtitleProofreading`
汇总已改词和 `reviewGroups`；REVIEW/企微给出合并提示，详细出现位置仍完整保留。
该阶段不更改发布授权或现有质量门禁。

### 模型选择与后续验证

这层词表不替代音频识别。对于看电影、游戏演示时的中英日混杂，下一步应对候选
窗口做自动多语言第二次转写，再与第一遍比较；目前只生成窗口，尚未自动调用第二
个模型。不要用 LLM 将乱码润色为流畅中文，也不要把两次 ASR 相同当作人工听写。

- [SenseVoice 官方说明](https://github.com/FunAudioLLM/SenseVoice)：已发布 Small
  checkpoint 支持普通话、粤语、英语、日语、韩语及语言/声音事件标签，适合低成本
  局部核对；不具有原生实名说话人识别，仍需单独的 VAD/CAM++ 流程。
- [FunASR 官方说明](https://github.com/modelscope/FunASR)：Paraformer 保留时间轴与
  吞吐优势；Nano 与多语言 MLT-Nano 是不同 checkpoint，不能混用语言覆盖结论。
  本项目 Nano/vLLM 路径支持真正的模型 hotwords，当前 Paraformer adapter 没有将
  hotword 直接传给 generate；只扩充热词配置不代表模型识别就会改变。
- [Qwen3-ASR 官方说明](https://github.com/QwenLM/Qwen3-ASR)：提供0.6B/1.7B模型，
  支持30种语言和22种中文方言的识别与语言判断；单独的 ForcedAligner 提供时间戳。
  可作为多语言对照方案，但本项目尚未接入，需实测 Windows/显存/吞吐和分歧样本。

第二遍候选仍优先复用已配置的 FunASR-family 模型和资源调度：限制音频窗口、调用
数量和总耗时，不给模型预设答案；有可靠词级对齐才考虑自动应用跨词改写。仅有
段级文本时保留为补充证据。VAD/LID/对齐分数均不能替代语义校验，尤其要检查人名、
否定、亲属关系、数字和背景播放归属。

评估时区分：同批已保存修订回放、真正独立的保留样本、整场端到端实测。只在具有
完整人工真值时报告 CER/WER；否则报告明确的规则覆盖、额外差异和待确认窗口。
新词表样本不能同时被称作独立测试集。逐次确认不会自动变成全局学习记录。

#### 局部热词对照的验收方法

诊断实验先核对音频内容与字幕时间轴；同名 Opus 和 SRT 不能证明逐段同步。
当相邻普通对白也对不上时，标记为时间轴未验证并从识别率分母排除，保留原始
截取参数和哈希。改变 FFmpeg 的 seek 位置不能自动修复源字幕漂移，也不能仅凭
一次内容匹配给整场应用固定偏移。先解决对齐，再讨论该片段的模型漏词。

用相同窗口分别保存无热词转写和少量规范姓名热词转写；缩短窗口、改变名单的
试验单列，避免把反复挑出的最佳输出算作独立准确率。热词输出是带提示的假设，
不得写进 `unpromptedChecks`，也不能单靠出现正确姓名就批准身份或字幕改写。
至少同时检查普通“随机／随即／自己”用法、静音、句中其他词是否退化；有名字
但句意、否定或数量仍错时继续待核。只有完整人工真值才能报告总体 CER/WER。

纯静音在送入生成式 ASR 前应由 VAD 门禁跳过；这不等于已经验证背景音乐、低声
对白或稀疏人声。热词解码与 `postprocess_hotwords` 的拼音模糊替换分开验收：后者
即使修好了标点和数字边界，也不能区分“随机应变”和人名“岁己”。不得把通用
模糊替换接成全局人名纠错。升级库或下载新 checkpoint 前，先在隔离环境复查
这些行为，不能把上游主分支修复当作 PyPI 发布版本已经具备的能力。

解码热词的负例也应包含“小睡一会儿”“小迷糊／小迷宫”“小明同学”和“小看”等
普通词。SeACo 原生解码在关闭文本后处理时仍可能把普通“小睡”偏置成“小岁”，
扩大姓名名单还可能影响词的一部分；增加热词不等于只修专名。生产继续保留空模型
`hotword`，采用已启用房间的受限后处理，不能将局部热词实验自动推广到整场。

参考：[热词导致截断和误替换的社区反馈](https://github.com/modelscope/FunASR/issues/3302)、
[稀疏电话语音与静音插词反馈](https://github.com/modelscope/FunASR/issues/3718)、
[拼音后处理边界修复](https://github.com/modelscope/FunASR/pull/3744)。
这些报告提供负例方向，不代表本项目每个模型都会复现同样问题。

#### 关键词预审的自动局部音频复核

`clipTopics.review.audioChecks.enabled` 显式启用关键词预审中的局部复核，默认关闭。
它仅处理 `recall.requiresSemanticConfirmation` 的歧义命中，独立于整场 ASR 和上述
Sui 字幕预校对。`topicAudio.ts` 选择一次固定上下文窗口；`topicAudioRuntime.ts`
绑定源媒体大小/mtime、原 SRT 哈希、证据哈希及 Python 实现哈希，调用
`python/topic_audio_checks.py`。没有全场重新转写、自动改变窗口重试或原 SRT 覆盖。

默认单窗上限30秒，每组3窗，每次录播处理最多6窗/180秒音频；单组进程上限180秒，
每次录播累计耗时上限360秒。配置不能突破代码的硬上限。相邻命中共用窗口；数量、
时长或耗时用尽的命中继续待核。预算作用域是本次 `generateTopicClips` 调用，人工
重跑是新调用，不承诺跨重跑累计。只使用本地缓存模型，不自动下载或升级依赖。

先用 FSMN-VAD 判定是否存在语音；无语音不调用 Nano。存在语音时，Nano 先不带
热词转写，再用两条有足够普通文字、按顺序匹配且不复用转写字符的邻近字幕核对
局部内容一致性。歧义命中所在 cue 和规范热词不能提供这项对齐依据。少于两条
可用旁证为 `inconclusive`，未匹配为 `mismatch`；这只是保守的一致性筛查，不能
证明精确时间戳、完整字幕正确或说话人身份。只有 `aligned` 才运行第二次规范
热词转写，默认名单为“岁己、小岁”，且必须属于本次配置的目标关键词。

两路文本分别存入 `audioChecks.windows[].unprompted` 和 `biased`，标明提示名单与
`timingPrecision: window`；不把整窗文本塞进可用于逐词纠错的 `unpromptedChecks.segments`。
AI 只能把它们当补充假设，带热词结果不能作为独立身份旁证。既有局部改词和人物
语义门禁仍生效；新音频不会自动授予改词、渲染或投稿许可。

`no_speech/mismatch/inconclusive/unavailable` 会将受影响命中强制保留为 `uncertain`，
即使模型回答 `mention` 或 `false_match`。空模型选窗由既有未决候选保留路径处理。
只依赖这些命中的切片保持 `needs_review`。独立、已核对的其他事件仍可按原规则审核。
`TOPIC_PLAN.json` 的分组和最终候选 `aiReview.audioChecks` 保存证据及错误状态；
每次尝试的输入、日志、WAV和结果写入源素材旁的 `temp/.../topic_selection/audio_checks/`。
成功结果经过请求、窗口、热词身份、原始文件复验及 WAV 哈希校验；失败不会重用旧结果。

Python 使用既有 `prepare_asr_runtime`/`GpuThrottle` 的游戏保护、进程策略与GPU节流，
复用 Nano backend 的配置并限制模型线程为2。已有活动 ASR 资源租约或另一局部复核
持有系统锁时立即保留待核；等待也受外层进程总超时限制。源执行 JS/Python 由下一次
子进程读取，新增 TypeScript 需通过 `workflow:activate` 激活；回退可关闭
`clipTopics.review.audioChecks.enabled`，保留证据文件供复查，不重放历史生产队列。

回归测试：

```powershell
npm test -- --runInBand src/scripts/asr/subtitle_proofreading.test.ts src/scripts/asr/evidence_sidecar.test.ts src/scripts/clipping/actor_review.test.ts src/scripts/clipping/own_review_report.test.ts
```

## 热词与错识别修正

ASR 配置支持全局热词、按 routing 命中的房间/主播热词，以及统一的后处理 corrections。

- `aliases`: 旧格式兼容，作为 safe corrections；在接收模型热词的 Nano/vLLM backend 也会作为 prompt 候选。`safe` 默认做词保护：如果来源词被识别成更长中文词条的一部分（例如 `粉碎机` 里的 `碎机`），会优先保留整词。
- `protect: false`: `safe` 规则/alias 的可选逃生口；默认 `safe` 替换会做词保护，只有显式设为 `false` 才恢复旧的子串替换行为。
- `aliases_as_hotwords: false`: 只把 `aliases` 用作后处理修正，不送进模型热词。适合 `碎机`、`碎即`、`岁几` 这类“错误识别形态”，避免模型被错误词反向提示。
- `hotword_terms`: 作为模型 prompt 候选但不会自动改写字幕；当前只有接收 `hotwords` 的 Nano/vLLM backend 会在 inference 使用，其他 backend 仍可通过 corrections/phoneme correction 处理。
- `contextual_aliases`: 只生成 contextual corrections，文本中命中 `require_nearby` 任一关键词时才替换。
- `ambiguous_aliases`: 只生成 ambiguous corrections，适合 `岁吉`、`碎几` 这类高歧义同音词；默认要求附近存在 `require_nearby` 提示词，并按局部 token 窗口判断，避免误伤普通词语。
- `corrections.safe`: 显式安全替换，等价于旧的 corrections 对象/数组。
  全局表对所有房间生效，不依赖 `subtitleProofreading.roomIds`；例如 `c几`、`C几`、
  `c 几`、`C 几` 与既有 `c级`、`c自己` 统一改为“岁己”，继续保留既有词边界保护。
- `corrections.contextual`: 显式上下文替换，必须配置 `require_nearby`，否则不会执行。
- `corrections.ambiguous`: 显式高歧义替换；默认按局部 token 上下文生效，适合需要“只改靠近主播语境的那一次出现”的情况。
- `context_window_tokens`: `contextual/ambiguous` 可选字段；限制 nearby 关键词与待替换词之间允许相隔多少个 token，默认 6。
- `match_mode`: `ambiguous` 可选字段；`token` 表示按局部 token 窗口判断，`transcript` 表示只要全文存在 nearby 关键词就允许替换。
- `boundary_sensitive`: `ambiguous` 可选字段；默认 `true`，避免把命中的别名嵌在更大词片段中时也替换掉。
- `corrections.exclude_when`: 为指定来源词配置保护短语；来源词出现在这些短语中时不替换。比如 `{ "小碎": ["小碎步"] }` 可保留“小碎步”，但仍会把独立的“小碎”改成“小岁”。
- `corrections.exclude_pattern`: 用正则模式保护指定上下文；当来源词与这些模式有重叠时不替换，适合比 `exclude_when` 更宽的片段保护。
- `phoneme_correction`: Paraformer/SenseVoice 的音素热词纠错。下发给 Python 时会自动带上当前 `corrections.exclude_when` / `exclude_pattern`（例如 `碎机 -> [粉碎机]`），并默认开启与 JS `safe` 相同的 jieba 分词边界保护（`boundary_protect`，可设 `false` 关闭）。保护词只维护在 `exclude_when`，不另外配一套白名单。
- `phoneme_correction.cross_segment_protect_when_next`: 显式配置只在指定后续前缀出现时启用的跨 segment 保护，例如 `{ "小睡": ["一会"] }`。只有稳定实名说话人不冲突、时间间隔不超过 `cross_segment_protect_max_gap_s`（默认 `0.3` 秒）的相邻段会参与；`UNKNOWN` / `SPEAKER_nn` 等低置信标签不会阻断。匹配时忽略边界标点和空白，所以 `小睡。| 一会儿` 会保护“小睡”，独立“小睡”仍正常纠正。

对于 `fun_asr_nano` 和 `fun_asr_nano_vllm`，模型提示词会整理成 `hotwords: ["岁己", "岁己SUI", "小岁", ...]` 直接喂给模型；`aliases_as_hotwords: false` 的错误别名只进入后处理修正。当前 JS adapter 对 Paraformer/SenseVoice 留空模型 hotword 字段，依赖 `phoneme_correction` 与统一 corrections。

后处理会先执行 `safe`，再执行 `contextual`，最后执行 `ambiguous`。其中 `safe` 默认会做词保护，避免把命中的 alias 嵌在更大的词里时也直接改写；如果环境安装了 `@node-rs/jieba`，会优先用它做中文分词来判断词边界，否则回退到内置轻量 token 切分。`ambiguous` 则继续优先按局部 token 上下文判断。

下例只展示字段形状，不是生产词表或 routing 快照。实际 `common_hotwords`、corrections 和房间 route 只以当前 `config/default.json` / `config/production.json` 为准。

```json
{
  "asr": {
    "common_hotwords": [
      {
        "word": "岁己",
        "weight": 20,
        "aliases_as_hotwords": false,
        "aliases": ["岁己SUI"],
        "hotword_terms": ["小岁", "岁己姐"]
      }
    ],
    "corrections": {
      "safe": [
        { "from": "岁己SUI", "to": "岁己" }
      ],
      "contextual": [
        { "from": "穗姐", "to": "岁己", "require_nearby": ["小岁", "前辈"] }
      ],
      "ambiguous": [
        {
          "from": "岁吉",
          "to": "岁己",
          "require_nearby": ["小岁", "前辈"],
          "context_window_tokens": 6,
          "match_mode": "token",
          "boundary_sensitive": true
        }
      ]
    },
    "routing": [
      {
        "match": { "room_id": "example-room-id" },
        "backend": "paraformer",
        "hotwords": [
          { "word": "示例专名", "weight": 20 }
        ]
      }
    ]
  }
}
```

当前 dispatch 行为：Fun-ASR-Nano / vLLM 会在推理时接收 `hotwords` 数组；Paraformer/SenseVoice 的 `hotword` 字符串当前由 JS adapter 留空，依赖 `phoneme_correction` 与统一 corrections。所有 backend 的 SRT 写出前都会应用 corrections。

生产的会话人名补漏分为受限纠错与疑似召回。栞栞房间只在“支持赛吉斯”局部语境
纠正为岁己；犬绒房间在全局“小碎”规则之外，补充附近有海獭、且同 cue 为“给小碎看／买／送”的收礼人
句式。两条规则独立判定，任一满足即可纠正“小碎”，不把房间条件强加给全局规则。
两者均保护小碎步、片、石等普通词及打碎动作；普通词保护可跨 cue，收礼人句式不跨 cue
拼接词组猜改。“随机／随即／自己／这一集／c机”不加入生产全局替换表，而由
[关键词预审的疑似召回](topic-event-editorial.md#疑似-asr-人名召回)标记原词再判断语义。

规则收集顺序为全局 corrections、房间 routing corrections、common/route hotword 派生
别名。同一原词的不同规则组合保留，各自保留目标、附近线索、窗口、边界及排除条件，
仅完全相同的规则去重，不按原词覆盖或拼成混合条件。重叠的同一处改词只计一次；
目标冲突时保留现有先收集规则优先的顺序。全局 `exclude_when` / `exclude_pattern`
同时继承到房间规则及热词派生别名；空的逐条排除数组不清除全局保护，逐条排除项继续追加。
生产“小碎”保留在显式全局 `corrections.ambiguous`，仍需满足原有局部语境和词边界，
不是裸词全局替换。高歧义词不要放进 `safe` 或整场 `contextual` 规则。

`punc_model` 是 best-effort：配置后会尝试加载 FunASR 标点模型并对 SenseVoice 输出文本恢复标点；加载或调用失败只会写 warning 到 stderr，不会中断 ASR。不同 FunASR/SenseVoice 版本对标点模型返回结构支持不完全一致，需要用真实音频验证。

Paraformer 的 `timestamp` 属于原始识别文本，标点模型生成的显示文本会先按中文字符、英文单词和可忽略格式差异做顺序对齐；插入标点、空格归一化和英文连字符变化不会丢弃字符级时间戳。真实词汇不一致或时间戳数量/结构无效时才回退到 `sentence_info`，没有可用句级时间时才使用整块 chunk 起止时间。ASR JSON 的 `timing_diagnostics` 会按 `char_timestamp`、`sentence_info`、`chunk_fallback` 统计来源，并在 `fallback_reasons` 中记录回退原因，便于检查字幕是否真的使用了精确时间。

## Compare 模式

### 空语音窗口与显式失败恢复

Paraformer 接力和实时 CPU 缓存使用同一 `asr_window_result` 校验。VAD 返回结构有效、
区间为空时，空列表代表无语音。`asr_vad_reuse` 将按配置检测的一次 VAD 投影到已提交
音频前缀，在 FunASR 原有批处理、标点与时间戳流程中复用；不再另跑一次 VAD，也不把
未提交部分的语音作为当前前缀的识别要求。适配器仅作用于当前隔离模型的一次请求，
成功或异常均恢复原方法，不改安装的 FunASR。

底层 ASR 全部返回空词时，FunASR 1.4.19 聚合为 `[]`，1.5.0 返回单条
`{"key": "...", "text": "", "timestamp": []}`。后者也可能表示批处理丢失结果。
两种格式都须核对底层调用，只有实际复用一次 VAD、返回数量与区间数一致、且每段
明确返回空 `text` 和空 `timestamp` 时，才允许保存已观察的覆盖范围。这表示模型
完成了识别但无可输出词，不声称 VAD 未检测到声音。缺少结果、
结构无效、部分区间未返回或非空原话被上层丢弃仍失败，不前移检查点。

接力 metadata 新增 `handoff_vad_s`、`handoff_generation_s`、`handoff_vad_reused` 和
`handoff_empty_decoding`，分别累计首次 VAD 耗时、复用 VAD 的生成流程耗时、复用窗口数
和上述有效空词窗口数；生成流程仍包含标点，不是纯 ASR 内核计时。
对齐 PCM 默认允许最多 0.5 秒的容器/视频音频尾差，明确记录日志并补零。
更大的尾差须从已解码末尾附近读取同一首条音轨的音频包直到 EOF，独立核对最后音频包
结束时间与 PCM 末尾相差不超过 0.5 秒，且不超出容器时长的原有容差；证据一致时才把
剩余视频尾段补为静音并记录实际尾差与音频 EOF。解码和核对均固定 `0:a:0`，
不裁剪或改写已有样本，不以增大全局容差放过缺音频。音频包缺失、探测失败、实际音频
覆盖不符、空文件或不完整 PCM 样本仍拒绝，不前移检查点。
源 Python 变更在下一子进程加载；常驻实时 worker 需空闲刷新。

查看中央字幕失败项使用 `node src/scripts/asr_queue_recovery.ts list`。
确认修复后使用 `node src/scripts/asr_queue_recovery.ts retry --ids <原任务ID,...> --note '修复及核验依据'`。
该入口只恢复 failed，同源已有活动/完成任务或原素材缺失时拒绝；保留任务 ID、
原参数、加入时间和失败历史，只重置本轮有界重试及旧进程所有权。由现有中央 worker
调度并复用检查点，不建立并行 ASR worker；入队不等于字幕或切片已完成。
恢复命令只写队列，不会唤醒已经因空队列退出的中央 worker。若恢复后持续 pending，
先检查 `/processing-files`、字幕队列和延迟回复任务；确认无正在执行或临近到期的其他
任务后，可重启现有 `danmaku-webhook` 让其在启动时读取原队列，再核对实际处理进度。

同一段媒体同时跑多个 backend：

```bash
node src/scripts/enhanced_auto_summary.js --asr-compare whisper,sensevoice "D:/path/to/video.flv"
```

输出示例：

```text
video.whisper.srt
video.sensevoice.srt
video.compare.json
```

`compare.json` 包含每个 backend 的 SRT 路径和字幕段数，便于人工 A/B 对比。

## 字幕后处理

统一字幕配置：

```json
{
  "subtitle": {
    "max_chars_per_line": 18,
    "max_chars_per_segment": 30,
    "min_duration": 0.7,
    "max_duration": 5.5,
    "gap_split_threshold": 0.45,
    "merge_short_segments": true,
    "avoid_overlap": true,
    "strip_punctuation": true
  }
}
```

当前第一版已统一做 segment 清洗、长句切分、避免重叠和 SRT 写回。`strip_punctuation=true` 时只在 SRT 输出阶段去掉常见中英文标点，ASR 原始结果和内部切分仍保留标点信息。`gap_split_threshold` 与 `merge_short_segments` 已预留，后续可以继续增强合并策略。

Paraformer 后处理仅移除相邻汉字之间的分词空格；英文词间及中英交界已有的空白折叠为一个空格。字符时间戳无法对齐而回退到 `sentence_info` 时也执行同一文本归一化，避免模型偶发的逐字空格直接进入 SRT。
空格和标点不占用词级时间戳，英文单词、缩写及连字符词保持完整；chunk 路径复用相同对齐规则，
缺失或不匹配的时间戳回退到完整 chunk 文本和时间范围，不通过删除空格凑对齐。
ASR 的 SRT 读取与证据 sidecar 共用换行合并规则，保留跨行英文词界并维持中文紧凑排版。
这些规则只保留识别结果已有的词界，不猜测拆分模型已经输出的连写单词；旧字幕和已烧录视频不会自动改写。

SenseVoice 时间轴优先使用 FunASR 返回的 `sentence_info` / `segments` 中的 `start` / `end`；如果当前模型只返回整段文本，则退回到 VAD chunk 级近似时间。默认 `merge_length_s=8`、`max_vad_segment_s=8`，避免把 VAD chunk 合并到过长。SenseVoice 首版时间轴不一定比 Whisper 的 `word_timestamps` 更细，建议用 Compare 模式实测。

### 字幕切分与边界

`paraformer_full_text_alignment()` 用识别器返回的**逐字时间戳**决定每条字幕的起止，不再把整句首尾直接当作一条字幕。

- **录播片尾**。切片时间轴修复会先核对解码音频与录播时长，再传入 `subtitle_media_duration_s`。只有所有原始字符时间戳都在片长内时，末条字幕的显示余量才能收至片尾。原始时间戳越界仍交给覆盖检查，失败日志会包含字幕区间和片长。未传入片长的任务保留原有显示策略。
- **单条宽度**：`max_subtitle_chars` 默认 16，按显示宽度计（ASCII 占半格），英文长句不会被字符数切碎。
- **起止吸附**：开头 = 首字 `start - 0.03s`，结尾（语音部分） = 末字 `end + 0.12s`。字幕因此紧随人声出现。
- **停留**：语音结束后字幕不立刻消失，而是继续显示 `SUBTITLE_TAIL_HOLD`（默认 1.2s）。上界是「下一条字幕的起点 - 0.08s」和「本条起点 + 6.5s」二者中更早的一个，所以既不会压住下一句，也不会在长静音里挂着不走。下一条紧跟时表现为无缝接力，而不是闪一下就没。`subtitle_tail_hold_s` 可按任务覆盖；说话人切分用 `tail_hold=0` 的真实语音跨度，避免把静音算进说话人区间。
- **断点优先级**：真静音 > 句末标点 > 逗号 > 词边界 > 字间。词边界来自 jieba（缺失时退回按标点断），绝不把词拆开；逗号的权重随本段字数衰减，避免"你好，"这类短碎片独立成条。
- **静音断开**：字间空隙 ≥0.9s 且声学确认没人说话才断。识别器漏字会留下假空洞，只按时间戳切会把有声台词切走。声学确认由 `make_speech_probe(audio, sample_rate)` 提供的 `voiced_fraction` 完成；拿不到音频时（`subtitle_speech_probe` 非 `true` 且未做说话人分析）退化为只断开 ≥1.5s 的空隙。
- **阅读节奏**：单条不超过 6.5s；不足 0.9s 时优先向前借静音，不侵占下一句人声；相邻字幕至少留 0.08s 间隔。

同一段 300 秒《影之刃零》实机（101 条 vs 旧 67 条）：

| 指标 | 旧：按标点断句 | 新：逐字对齐 |
|---|---:|---:|
| 最长单条 | 14.59 s | 3.81 s |
| 超过 6.5s 的条数 | 7 | 0 |
| 单条最大字数 | 24 | 16 |
| 字幕压着静音的时长 | 155.8 s | 95.0 s |
| 单条最长压静音 | 10.7 s | 2.84 s |

识别文字逐字一致，只改时间轴与断条。

同一份逐字结果再加 1.2s 停留（102 条不变，0 条重叠）：

| 指标 | 无停留 | +1.2s 停留 |
|---|---:|---:|
| 平均单条时长 | 1.75 s | 2.28 s |
| 最长单条 | 3.80 s | 4.45 s |
| 字幕消失到下一句出现（中位） | 0.39 s | 0.08 s |
| 同上，空档总计 | 125.6 s | 72.3 s |
| 空档 >1.5s 的条数 | 26 | 15 |

29 条吃满 1.2s，39 条被下一句提前截断，34 条本来就是紧接下一句（视觉上是切换而不是闪退）。

## 说话人处理配置与输出

所有 FunASR-family backend 共用上一节的 post-ASR adaptive engine；各 backend 可分别决定是否启用。生产主路径是 Paraformer `enable_speaker=true` + `speaker_detection_mode=auto`。SenseVoice/Nano 也可配置同一组 CAM++、阈值和 references，但不等于生产默认 route。

参考声纹示例：

```json
{
  "asr": {
    "sensevoice": {
      "enable_speaker": true,
      "spk_model": "cam++",
      "speaker_references": [
        {
          "speaker": "岁己SUI",
          "audio_path": "D:/path/to/sui_single.wav",
          "chunk_s": 8,
          "max_chunks": 20
        },
        {
          "speaker": "栞栞",
          "audio_path": "D:/path/to/shiori_single.wav",
          "chunk_s": 8,
          "max_chunks": 20,
          "state": "calm_chat"
        },
        {
          "speaker": "栞栞",
          "audio_path": "D:/path/to/shiori_excited_game.wav",
          "chunk_s": 8,
          "max_chunks": 20,
          "state": "excited_game"
        }
      ],
      "speaker_reference_threshold": 0.45
    }
  }
}
```

仓库内的默认参考音频登记在 `data/asr_speaker_refs/manifest.json`，对应目录说明见 `data/asr_speaker_refs/README.md`。参考库不是某场联动的白名单；已登记且满足质量要求的主播始终共同参与开放集匹配。当前生产参考包括：

- 岁己 -> `data/asr_speaker_refs/sui.wav`
- 栞栞平静聊天 -> `data/asr_speaker_refs/shiori.wav`
- 栞栞激动游戏 -> `data/asr_speaker_refs/shiori_excited_game.wav`
- 栞栞近期聊天/变声状态 -> `data/asr_speaker_refs/shiori_recent_solo.wav`, `data/asr_speaker_refs/shiori_recent_august.wav`, `data/asr_speaker_refs/shiori_recent_august_alt.wav`, `data/asr_speaker_refs/shiori_recent_august_24.wav`, `data/asr_speaker_refs/shiori_august_24_fragmented.wav`
- 栞栞唱歌状态 -> `data/asr_speaker_refs/shiori_singing.wav`, `data/asr_speaker_refs/shiori_singing_august_24.wav`
- 瑞娅 -> `data/asr_speaker_refs/rhea.wav`
- 三理 -> `data/asr_speaker_refs/mit3uri.wav`
- 米汀 -> `data/asr_speaker_refs/miting.wav`
- 弥月 -> `data/asr_speaker_refs/mizuki.wav`

参数说明：

- `enable_speaker`: backend 的 master switch。
- `speaker_detection_mode`: `auto` 先 probe；`always` 强制完整处理。
- `spk_model`: 当前使用 `"cam++"`；模型与主 Paraformer 分开缓存。
- `preset_spk_num`: 保留兼容字段，但当前 adaptive probe/full clustering 不把它作为 oracle speaker count。
- `speaker_merge_threshold`: 聚类合并阈值，当前默认 `0.78`；具体生产值以 config 为准。
- `speaker_references`: 可选已知单人音频；完整处理选中后才延迟构建 prototypes。同一 `speaker` 可用不同 `state` 登记多份参考，以覆盖平静、激动、游戏麦等稳定声学状态。
- `speaker_reference_threshold` 与 `speaker_reference_margin`: 约束 cluster 最佳分数和相对第二名的 margin；`speaker_reference_min_support_chunks` 与 `speaker_reference_min_support_ratio` 进一步要求多句重复证据。
- `speaker_reference_prototype_*`: 控制每个状态内的离群过滤、原型合并和最大原型数；当前生产上限为 10，以覆盖同一主播的多个声学状态。单个状态只有一条样本时不会独立形成受支持原型；仅有一条参考的旧配置仍保留兼容回退。
- `speaker_row_reference_threshold` 与 `speaker_row_reference_margin`: 逐句实名门槛。已实名 cluster 也不会无条件覆盖内部所有短句，避免混说、游戏语音或聚类污染被批量实名。
- `speaker_reference_consensus_*`: 用已确认的同名参考簇补足声学过分裂；普通共识默认中心相似度门槛为 `0.60`，极弱但与高置信同名簇接近的碎片另需当前生产配置中的 `0.70` 锚定相似度、至少一块直接证据、分数和 margin 门槛。所有参考说话人仍同时竞争，证据不足继续匿名。
- `speaker_constrain_to_references`: 保留兼容字段；当前 JS adapter 明确传 `false`。未知声音保留 `SPEAKER_nn`，planned roster 不改变这一开放集行为。

这是 speech-chunk 级聚类和句子级 dominant-overlap 投影，不做逐词级重叠说话分离。多人同时说话、背景音、变声、距离麦克风差异大时仍可能过分裂、合并或变为 `UNKNOWN`；应通过 metadata 和 review SRT 复核。

## ASR 输出与通知契约

统一数据链：

```text
Python speaker_processing
  -> asr_backends.normalizeAsrResult()
  -> enhanced_auto_summary.js: [[ASR_TIMING]] + .asr_meta.json
  -> MikufansWebhookHandler 慢 ASR 监控
  -> DelayedReplyService 完成通知
```

操作证据与下游语义用途不同：

- `<base>.asr_meta.json`：backend/model、总耗时、各阶段 timing 和完整 `speakerProcessing` 决策；完成通知从这里读取。
- `[[ASR_TIMING]]`：父队列解析的机器可读日志；慢 ASR 提醒从这里读取。
- `<base>.asr_speakers.json`：按 speaker 汇总的时长、分数、planned/actual participants 和 streamer IDs；融合、clip 与漫画使用它。
- `<base>.srt`：始终不带 speaker 前缀，保持旧融合/发布流程兼容。
- `<base>.speaker.srt`：单独的人工 review 字幕；有 label 时写 `[speaker score]` 前缀。

判断是否完整跑过 speaker 必须看 `speakerProcessing.status` / `full_run`，不能只用某个 timing 是否非零推断。常见 status：

- `disabled`：backend 未启用 speaker。
- `skipped_single_speaker`：auto probe 可信单人，未跑完整聚类和 reference matching。
- `full_completed`：完整处理成功。
- `failed`：speaker 阶段失败，ASR 文本仍保留。

`enhanced_auto_summary.js` 在 ASR 结束后发出 `[[ASR_PHASE_DONE]]`；父队列此时可释放 ASR 槽位，但融合、AI、clip、漫画和回复仍可能继续运行。

## ASR speaker summary 与多参考图

ASR 完成后会在 SRT 同目录 best-effort 写出 speaker sidecar：

```text
xxx.srt
xxx.speaker.srt
xxx.asr_speakers.json
```

普通 `xxx.srt` 始终不带说话人标签，适合原有融合/发布流程。只要 normalized ASR 结果里有 speaker label，就会额外写 `xxx.speaker.srt` 作为人工 review 用字幕。这个文件会强制在每条字幕前标注 `[speaker score]`，例如 `[栞栞 0.53]`；标签前缀不会被自动换行拆开。后续生图逻辑不依赖人工 review 文件。

格式示例：

```json
{
  "input": "xxx.m4a",
  "backend": "sensevoice",
  "hostRoomId": "25788785",
  "speakers": [
    {
      "label": "岁己SUI",
      "totalSpeechSeconds": 1234.5,
      "segmentCount": 320,
      "avgScore": 0.72,
      "maxScore": 0.91,
      "isUnknown": false
    }
  ],
  "appearedStreamerIds": ["sui", "shiori"],
  "extraAppearedStreamerIds": ["shiori"]
}
```

`appearedStreamerIds` 只来自 ASR segment 中真实识别到的 known speaker。字幕文本里提到某个主播名字，不会自动加入参考图；mentioned streamers 可以作为后续上下文能力预留，但默认不参与生图。

参考簇共识只用于补足弱声学簇：弱簇必须自行满足最低分数、margin、重复支持和簇中心相似度，并且与已经高置信识别出的同名参考簇一致，才会获得该实名标签。没有这些独立证据的 `SPEAKER_nn`/`UNKNOWN` 簇保持匿名；房间是否单主播不会改变说话人判定，也不会覆盖有重复证据指向其他参考说话人的字幕行。

开启多参考图需要配置全局开关、房间开关和主播实体库：

```json
{
  "ai": {
    "comic": {
      "multiReferenceImages": {
        "enabled": false,
        "maxExtraCharacters": 2,
        "minSpeakerScore": 0.64,
        "minSpeechSeconds": 8,
        "minSpeakerMaxScore": 0.8,
        "minSpeakerSecondsWhenLowScore": 900,
        "includeUnknownSpeakers": false,
        "useMentionedOnlyAsContext": true,
        "appendCharacterDescriptions": true,
        "imageOrder": ["host", "appeared_streamers", "cover", "screenshots", "default"]
      }
    },
    "streamerRegistry": {
      "sui": {
        "displayName": "岁己SUI",
        "roomIds": ["25788785"],
        "speakerLabels": ["岁己SUI", "sui", "SUI"],
        "referenceImages": ["src/scripts/reference_images/25788785.png"],
        "characterDescription": "岁己SUI，白发红瞳女生。"
      },
      "shiori": {
        "displayName": "栞栞",
        "speakerLabels": ["栞栞", "Shiori"],
        "referenceImages": ["src/scripts/reference_images/shiori.png"],
        "characterDescription": "栞栞，……"
      }
    },
    "roomSettings": {
      "25788785": {
        "multiReferenceImages": {
          "enabled": true,
          "maxExtraCharacters": 2,
          "minSpeakerScore": 0.64,
          "minSpeechSeconds": 8,
          "minSpeakerMaxScore": 0.8,
          "minSpeakerSecondsWhenLowScore": 900
        }
      }
    }
  }
}
```

`ai.comic.multiReferenceImages` 是全局默认；`ai.roomSettings[roomId].multiReferenceImages` 可以覆盖。默认配置保持 `enabled=false`，不会改变原来的单主播参考图、封面、截图、默认图兜底逻辑。

`asr.sensevoice.speaker_references[].speaker` 建议填写 `streamerRegistry` 里的 `displayName` 或 `speakerLabels` 之一。只有 speaker label 能映射到 `streamerRegistry` 时，才可能进入多参考图。如果输出只是 `SPEAKER_00` / `SPEAKER_01` 聚类标签，系统无法知道对应主播是谁，因此不会加入多参考图。

多参考图收集顺序：

1. 房间主人参考图。
2. 实际出声的额外主播参考图，每人最多第一张存在的图。
3. 直播封面。
4. 直播截图。
5. 默认参考图兜底。

当前保守限制总输入图片数最多 4 张。参考图路径可以是项目根目录相对路径，也可以是绝对路径；路径不存在只 warning，不会中断生图。

常见情况：

- 只有 `SPEAKER_00` / `SPEAKER_01`：不会触发多参考图。
- `UNKNOWN`：不会触发。
- `avgScore` 低于 `minSpeakerScore`、出声时长低于 `minSpeechSeconds`，或 `maxScore` 低于 `minSpeakerMaxScore` 且出声时长短于 `minSpeakerSecondsWhenLowScore`：不会触发多参考图；这不会把 review SRT 中原本的 known speaker 标签改成 `UNKNOWN`。
- 没有 `speaker_score`：允许按 `minSpeechSeconds` 过滤通过，日志会说明分数缺失。
- sidecar 缺失：生图阶段打印 INFO 并保持原逻辑。
- 多参考图可能串角色：prompt 已约束不要混合发色、服装、配饰，但图像模型不能保证完美。

## 验证当前 Paraformer / adaptive speaker

### 静态与单元测试

```powershell
python -m unittest tests.test_sensevoice_speaker -v
npm test -- --runInBand src/scripts/asr/asr_backends.test.ts src/scripts/asr/speaker_once_registry.test.ts src/services/bilibili/DelayedReplyService.test.ts
npm run type-check
npm run build
```

Python adaptive tests 不在 Jest 的 TypeScript `testMatch` 内，必须单独运行。测试可验证 probe 决策、fail-open、embedding reuse、reference margin、路由和 metadata 契约，但不能替代真实 FunASR/CUDA 运行。

### 真实样本

1. 使用 `tmp/` 下的 disposable/ignored 音频副本。若同名 `.srt` 已存在，先改名或删除，否则 `enhanced_auto_summary.js` 会直接复用字幕并跳过 ASR。
2. 在 PowerShell 设置 production 环境后运行真实入口：

   ```powershell
   $env:NODE_ENV = 'production'
   node src/scripts/enhanced_auto_summary.js "D:/path/to/sample.wav" --asr-backend paraformer
   ```

3. 日志应先显示主 Paraformer pipeline 的 `spk=0.000s`，产生 `sentence_info` 后才进入 adaptive speaker。
4. 对照 `[[ASR_TIMING]]` 和同名 `.asr_meta.json`，检查 `speakerProcessing.status`、`decision`、`full_run`、counts 和 timings 一致。
5. 验证 forced-full 时另用 disposable 副本并设置：

   ```powershell
   $env:ASR_ENABLE_SPEAKER_ONCE = 'true'
   ```

   结果应为 `mode=always`、`full_run=true`。手工验证看到 `[[ASR_PHASE_DONE]]` 后应停止进程，避免继续执行 AI、发布、回复或其他外部副作用。

首次模型下载和 CUDA cache 可能耗时；真实运行会在样本旁写 SRT/sidecar。单元测试和 type-check 不是 model loading、device placement、pipeline ordering 与 metadata wiring 的运行证据。

## 逐段身份与切片证据

### 本场参与者自动发现

新 ASR 任务在转写前运行 `asr/participant_collection.js`：读取录播文件名的标题和开播时间，
复用本机动态接口取得近期预告，按房间和实际场次日期解析联动候选。复合排期按带日期的分句核对；
“今晚和甲联动，明天和乙联动”只把甲纳入今晚。未找到嘉宾线索不等于已证明单播。
`asr.participantDiscovery.enabled: false` 可关闭采集；已有字幕的晚安流程仍可从同场标题和动态建立候选背景。

`asr.participantDiscovery.visual` 控制稀疏画面采集，支持 `enabled`、`provider`、`model`、
`maxFrames`、`timeoutMs`、`maxTokens` 和 `reasoningEffort`。启用后在原始视频被转成音频、清理前
均匀抽取画面，复用既有多模态文本客户端。角色对照图属于登记参考，不属于直播画面证据；
纯外貌相似只产生候选。两个不同时间、不同画面中的具名现场面板才支持视觉在场，不能给语音署名。
单张立绘、弹幕提及、游戏人物、被观看内容和封面海报均不会直接确认嘉宾到场。
开播事件非阻塞保存房间标题、封面及哈希到 `data/runtime/participant-room-snapshots`，延迟的 ASR
优先使用同场快照。缺快照时，只在仍在直播或已知下播后十分钟内、API 开播时间仍与录播相符时采集；
旧录播不能使用今天的房间封面。开播事件处理器属于常驻服务，部署新的服务版本后才开始积累快照；
ASR/晚安的脚本改动则由后续新启动任务读取。
少量画面无法证明全场单播，也可能漏掉短暂或只有声音的嘉宾。

同名 `.participant_discovery.json` 保存 `candidate/planned/confirmed`、场次判断、时间、来源、
拒绝原因、媒体绑定和人物目录摘要；模型请求和图片证据留在忽略的 `temp/` 目录。
相同图片、模型、设置和来源的视觉结果复用；未决请求不因调用端超时而自动重发。
候选多人场次会强制完整 CAM++ 处理并启用 `row_verified`，仍使用整个已启用参考库竞争，
不会把候选名单当作声纹白名单，也不会降低阈值。仅在 manifest 登记的音频不自动启用；
新参考经独立来源与负例验证后，还需加入生产 backend 的 `speaker_references`。

`.asr_speakers.json` 同时保存发现线索和音轨中实际通过声纹统计的人物，包括名单外的命中。
`constrainedToRoster` 为 false；缺少匹配分数或局部证据拒绝的名字不会因时长足够而算作出声。
普通 SRT 和 `.speaker.srt` 都有独立哈希绑定的 `.asr_evidence.json`，避免选用审核字幕后丢失
局部 mixed/unknown。晚安完整输入、浓缩输入和切片保留不同说话人边界；房主身份不能补全未知发言。
配图还区分声纹确认、现场确认和在场待核：被观看的一帧不能证明某人整场缺席，但也不能用其声音
直接声称她在现场互动。`ai.comic.multiReferenceImages.discoveryEnabled` 允许同场多人线索自动启用
最多四位额外人物；每位仍必须通过房主参考可用、声纹分数、出声时长和在场排除规则。
只有本场发现且通过上述声纹条件的人可越过历史 `allowedExtraStreamerIds`；无声纹的候选、
只有提及的人物和无关的全库匹配不因此取得绘制资格。普通/unknown/solo 场次沿用原规则。

`asr.speaker_identity` 支持 `policy: "row_verified"`、`room_ids` 和
`min_seconds`（默认2秒）。只有白名单房间传入新策略；默认继续使用既有策略。
新策略不把整簇多数身份或最高分覆盖到未通过局部阈值/间隔校验的片段。
短语音、局部拒识、覆盖不足或混合说话人保留 `UNKNOWN`，且不会被原有平滑器重新实名。
不要通过降低声纹阈值或把房间主人当真值来减少 unknown。

CAM++ 嵌入按精确音频样本长度分桶后批量推理，再恢复原始窗口顺序。当前 FunASR CAM++
前端虽然计算了长度，但统计池化没有使用补齐掩码；混合长度批次会让同一声音的分数随其他窗口
长度变化。等长分桶不裁剪音频、不改变说话人边界，也不修改匹配阈值。固定八秒参考仍可批量处理；
实际对白长短不同，可能退化成较多单条推理，所以必须同时记录 speaker 阶段耗时与拒识变化。
对无效返回数不向后错位分配嵌入，保持对应窗口未知。常驻 worker 在配置的空闲保留窗口到期后才释放，
下次新 worker 才载入新的 Python 实现；运行中的转写不会热替换算法。

ASR结果的 `speaker_evidence` 保留原始声学窗口、逐窗口label/score/margin、
threshold、参考数量、cluster、scope和policy，经JS规范化写入与普通SRT哈希绑定的
`.asr_evidence.json`。切片使用这些结构化信息，不把旧 `[名字 分数]` 字符串当逐句真值。
声学窗口不等于逐词时间；跨不同人或未知窗口的字幕不得涂成单人。

经人工听审，或经明确授权的独立来源交叉核验后的少量参考可显式使用 `preserve_exemplars: true`，保留2-24个独立音频样本，
避免原型压缩删除稀少但真实的声音状态。默认参考仍走原型压缩和同一缓存机制。
该开关不是身份认证：必须保留参考来源、音频哈希、核验方式、跨日期留出与误认负例。
来源交叉核验应核对本人账号、投稿者或原录播资料、画面和连续内容，并以其他来源验证声纹；必须明确 `humanAudited: false`，不得冒充人工听审。
未经核验的录播房主片段不得仅因标题/目录名匹配而正式入库。

下一场名单继续使用 `asr:speaker-once -- enable ... --participants ...`。
为指定既有录播登记名单可运行：

```powershell
npm run asr:speaker-once -- attach-recording 岁己 --media "录播.flv" --srt "录播.srt" --participants 小绒
```

生成同名 `.participants.json`，绑定媒体绝对路径、roomId和SRT哈希。相同输入可重复执行；
已有不同名单或字幕变化时拒绝覆盖，应先人工核对旧侧车。登记名单不触发转写、选材或上传。
自动选材需要另外启用 `ownStreamClips.attribution` 才使用新的人物与动作复核路径。

人物目录缺声纹时可显式开启 `attribution.dialogueEnabled` 做独立文本对话推断。
首次动作复核仍有身份歧义，且局部文本或已登记参与者提示可能多人时才追加分析；不要求先有场次名单。
它与声纹证据分开保存，不会改写ASR标签。身份锚点和被支持的动作句均检查声纹冲突，冲突继续待核。
静态立绘只作为同场线索，不直接赋予某句发言者身份。`auto`探测认为单人时仍可能跳过完整speaker阶段，此时不能冒充已实名。

生产可按同一房间白名单分别启用 `asr.speaker_identity` 与 `ownStreamClips.attribution`。
源CLI由下播处理进程新启动时读取配置；只修改这些JS/Python能力和配置无需替换compiled workflow或重启Webhook。
切换前检查是否有正在运行的ASR/选材进程，既有进程不保证重新加载配置；不要中断正在处理的录播。
回退只关闭对应的attribution开关、将speaker policy改回legacy，不删除已产生的证据或审核记录。

## 常见问题

- `funasr 未安装`: 在运行脚本的 Python 环境中安装 `funasr modelscope torch torchaudio`。
- `CUDA 不可用`: 将 `asr.sensevoice.device` 改为 `cpu`，或修复 PyTorch CUDA 安装。
- `模型加载失败`: 检查模型名、网络、ModelScope 缓存目录和磁盘空间。
- `输入音频不存在`: 确认传入路径存在，路径包含中文时建议使用 UTF-8 Python 环境。
