# dsh-browser-unified (AGPL full edition)

Unified DeepSeek Harness browser-bridge plugin: the `@caob23/dsh-browser-control` wiring merged
with the unified URL policy, self-update / design-registry tools, and — since 0.3.0 — a GUI
Settings section. Uses the same DSH Browser Control extension and the same instance id /
settings namespace (`browser-bridge`) as the upstream plugin it replaces.

| 项 | 值 |
|---|---|
| 包名 | `dsh-browser-unified` |
| 版本 | 0.12.0-rc.1 |
| 许可证 | **AGPL-3.0-only**（含 caob23 收编代码；归属与合规见 NOTICE.md） |
| 实例 id / 设置命名空间 | `browser-bridge`（与 @caob23 一致，便于迁移） |
| 提供 | 32 个 `browser_*` 工具、协议 v2 桥（连接池 / 窗口归属 / 单桥降级）、`browser_sandbox`、`GuardedBridge` URL 策略守卫、自更新三件套、GUI「浏览器」设置分区 |

> 不含 caob23 派生代码、希望 MIT 许可的请用同仓库的 MIT 版 `dsh-browser-unified-mit`
> （`packages/browser-unified-mit`）——但它不带浏览器桥与 `browser_*` 驱动工具。

## 功能

- **浏览器驱动**：桥接 DSH Browser Control 扩展（CDP），32 个 `browser_*` 工具（含 `browser_wait` 等待原语，2026-10-10 从同伴件 `dsh-browser-buddy` 合并进来的 `browser_tools` / `browser_frames` / `browser_frame_eval`，以及 v0.12 的 `browser_sandbox`）
  （navigate/read/snapshot/click/type/press/scroll/tabs/evaluate/screenshot/cleanup/
  console_log/network_log/network_clear/pdf/emulate/sandbox）。
- **协议 v2 与连接池（扩展 1.1.0）**：扩展可同时连接多个桥；`hello` 带 `instanceId` / `windows`，窗口按 `windowId` 记录归属，别的桥操作不属于它的窗口会被 `owner-mismatch` 拒绝；旧协议扩展连接时以 `degraded: single-bridge` 降级并注明 `protocolNote`。popup 里能看到并修改窗口归属。
- **`browser_sandbox`**：`open | reset | close | status`，另开一个独立 userDataDir / 端口 / shotsDir 的临时浏览器，回执带 `env: sandbox`。默认找不到扩展目录时会依次找包内 `extension/`、浏览器 profile 里记录的已加载扩展路径；Windows 上按默认安装位置找 Edge/Chrome，并按临时目录匹配进程后结束进程树、清理临时目录。
- **后端 seam 与回执标注**：每条 `browser_*` 回执和报错末尾追加 `backend=extension` 或 `backend=sandbox`；插件提供 `browserBackend` 服务（`resolve` / `current` / `list`）。沙盒后端负责 `browser_sandbox` 的生命周期；`browser_*` 命令走扩展后端。
- **URL 策略守卫（GuardedBridge）**：`nav` / `tabs.open` 先过统一 `UrlPolicy` 再发给扩展。
  `urlMode: public`（默认）拦私网/回环/云元数据目标；`urlMode: intranet` 放行本地/LAN。
  **云元数据端点可配置**（0.3.0）：`blockMetadata` 总开关 + `metadataHostnames` /
  `metadataIps` 两条列表，列表**整体替换**内置默认（内置仅作初始值），供非 AWS/GCP/Azure 云
  与自建部署按需维护；改策略只重建守卫、不重启监听。已知边界：仅拦工具发起的导航，页面内请求
  拦截（route 化 / WebSocket / DNS-rebinding）属后续里程碑（design 条目 de-005）。
- **GUI「浏览器」设置分区**（0.3.0）：DSH 设置对话框左侧新增独立分区，逐项即时编辑
  enabled / urlMode / 端口 / 令牌 / 截图目录 / registry 目录 / 云元数据端点列表
  （settings.section 注册；client 半区为手写 `__ModuleLoader__` bundle，无新增构建链）。
- **自更新/设计注册表三件套**：`browser_check_update`（只读查上游漂移）、
  `browser_design_show` / `browser_design_edit`（读 / 审批门控写 `design/registry.json`，写前
  备份、fail-closed）。

## 配置

GUI：设置 →「浏览器」；等价 profile YAML（`cordis.patch.yml`）：

```yaml
- id: browser-bridge
  config:
    enabled: true
    urlMode: public            # public | intranet
    blockMetadata: true
    metadataHostnames: [metadata, metadata.google.internal, instance-data, instance-data.ec2.internal, metadata.azure.internal, metadata.tencentyun.com]
    metadataIps: [169.254.169.254, 100.100.100.200, fd00:ec2::254]
    registryDir: '<repo-dir>'            # 指向本仓库根（含 design/registry.json + upstream-baseline.json）；留空读包内 registry/
    # port: 9777, token: dsh-local, shotsDir: dsh-browser-shots
```

字段校验（违反即写入被拒并报错）：条目须能通过主机名归一化、≤253 字符、无协议/路径/空白/控制字符；
每列表 ≤64 条；token 非空；urlMode ∈ {public, intranet}。

### 设置项细节

界面上每项只留一句，具体规矩在这里。

**云元数据端点拦截**：内置默认是 AWS / GCP / Azure 的 `169.254.169.254`、阿里云的
`100.100.100.200`、IPv6 的 `fd00:ec2::254`，以及 `metadata` / `metadata.google.internal` /
`instance-data` / `metadata.azure.internal` / `metadata.tencentyun.com` 等主机名。
两个列表是**整体替换**语义：改了就等于换成你给的那份，不是追加；清空表示不拦这类。
主机名支持 `*.suffix` 通配（`*.baidu.com` 拦全部子域），条目须通过归一化、≤253 字符、无协议/路径/空白。
关闭这一项表示接受页面访问实例元数据服务（例如自建 VPC 沙箱内确实需要）。

**访问控制**：外网 / 局域网 / 本机三个域各自可选 放行 / 需审批 / 拒绝。
需审批＝陌生主机弹一次批准并记住本次会话；拒绝＝一律拒绝；白名单主机在「需审批」下免批准。
「允许临时授权」关掉后该域不再弹批准，只能靠白名单放行。
受限态（无法请求审批时，如完全权限模式）另有一档 ask 策略：忽略＝ask 失效、黑白名单等其余规则照常；
放行＝连黑白名单一并忽略（云元数据、内嵌凭据、DSH 控制页拦截、路由档这些红线仍生效）；禁止＝直接拒绝。

**工具面分层**：开启后只把常驻白名单与「已展开组」的工具交给模型，其余组对模型不可见，
需要时让模型调 `browser_tools enable <组>`。组名：`interact`（点击/输入/按键/滚动）、
`debug`（求值/日志/网络/截图/PDF）、`session`（标签页/导航）、`frames`（iframe）、`registry`（设计注册表与问题登记簿）。

**自动拉起浏览器**：两条路共用同一套目标配置（浏览器可执行文件 + profile）。
「断线自动拉起」＝扩展断开超过容忍秒数后拉起；「模型调用时自动拉起」＝任何 `browser_*` 调用发现扩展未连接时，
先唤醒、等它连上再执行本次调用（等待上限可配）。前置条件是目标 profile 里已装扩展；
或用「临时干净实例 + 未打包扩展目录」的免 profile 方式。默认都关。

**允许模型加防误触浮层**：开启时模型可调 `browser_hold` 在标签页上加一层可取消的浮层
（画面变暗、写明它在做什么；用户双击任意处或连按两下 Esc 接管）。关掉后 `browser_hold` 的一切实参
（含 `status` / `off`）都被拒——不想要这层浮层时不必担心模型还能往页面上放东西。

**浮层出现方式**：`黑名单`（默认）＝模型开始操作某个标签页时自动补上防误触浮层；你双击接管、
或模型 `browser_hold action=off` 之后，这个标签页本会话不再自动补（不然接管等于没接管）。
`白名单`＝只在模型主动调用 `browser_hold` 时出现。浮层只在**操作类**命令（点击/输入/按键/滚动/
导航/求值）前补，读取与截图不会把页面盖住。

**浮层盖不住时会说出来**：浮动层挂在页面的顶层文档上，但**全屏元素**位于浏览器的 top layer，
层级再大也压不过它。所以扩展会按当前全屏状态选挂载点（全屏元素是 `<iframe>` 时挂不进去），
并监听 `fullscreenchange` 跟着搬；同时现场量一次命中测试，盖不住就回 `covered:false` + 原因
（`fullscreen-behind-top-layer` / `fullscreen-iframe` / `hit-test-miss`），回执里明说"没盖在用户眼前"，
不会拿一句"已锁住"冒充用户已知情。

**脚本越界导航检查**：`browser_evaluate` 跑完后比对标签页地址，若被脚本带到当前策略不允许的地址
（分域拒绝或需审批），这次调用直接报错说明，而不是静默成功。脚本本身拦不住（`location.href = …`
不经过任何策略），这一项只保证「发生时不静默」；该标签页后续命令随后也会被拒。

**读取与定位**：`browser_find` / `browser_snapshot` / `browser_read` / `browser_click` / `browser_type`
都走 **composed tree**，即可以看见并操作 open shadow root 里的元素（`document.querySelectorAll`
是进不去的；页面看得见、工具看不见且不报错，是很难查的一类）。`browser_read` 还会把 shadow root
里的文字接在正文后面，并报告"与上次读取相比正文是否变过"。快照给的 ref 在页面重渲染后会失效，
这时点击/输入会用快照留下的指纹（标签 + 可访问名）重定位一次，回执里带 `relocated: true`。
`browser_wait` 新增 `stable` 参数（等正文停止变化 N 毫秒），用于"内容晚到 / 反复重渲染"的页面。

**令牌**：界面里显示当前值，右侧「换一个随机值」生成 128 位随机串。内置默认 `dsh-local` 是公开值，
同机任何程序都能冒充这个桥，所以装完建议换掉，并把同一个值粘进扩展弹窗保存（扩展断开重连即生效）。

**允许访问本 DSH 页面**：开启后模型能打开并操作本机 DSH 控制页，其中包含会话列表与审批界面；
关闭时一律拒绝，且关闭即时生效、开启需二次确认。开启后仍受云元数据、内嵌凭据、黑名单等红线约束。

**检查更新**：只读，与仓库最新发布比一次版本号，不安装任何东西。本机版本是预览版
（`x.y.z-beta.n`）时允许与预览版比较；本机版本高于最新发布时显示「已领先」而不是「有新版本」。

## 本地构建与打包

```bash
cd packages/browser-unified-plugin
npm run build-pack        # tsc 编译 src -> lib/；client/client.js -> lib/client.js；拷贝仓库 extension/；npm pack 到包根
# 或： node scripts/build-pack.mjs     （--no-pack 只编译+拷贝 client/extension）
```

产物：`dsh-browser-unified-0.12.0-rc.1.tgz`（包内带 `extension/`，`browser_sandbox` 不配 `autoLaunchExtensionDir` 也能找到未打包扩展）。

## 安装

```bash
cd <dsh-profile-dir>                     # 你的 dsh web profile 目录
pnpm add ./dsh-browser-unified-0.12.0-rc.1.tgz
# package.json:
#   dependencies:        "dsh-browser-unified": "file:dsh-browser-unified-0.12.0-rc.1.tgz"
#                        "browser-unified-core": "file:<abs path to packages/browser-unified-core>"
#   dsh.profile.bundles: 加入 "dsh-browser-unified"（移除旧 @caob23/dsh-browser-control）
# 重启 dsh web 生效（宿主与 client 半区均需重启加载）；浏览器扩展（DSH Browser Control）不变。
```

Chrome 扩展请前往上游仓库 [caob23/dsh-browser-control](https://github.com/caob23/dsh-browser-control/releases) 下载。

## 许可与归属

- `LICENSE`：AGPL-3.0 全文。
- `NOTICE.md`：完整来源矩阵——caob23 `ws.ts`/`server.ts`/接线层（AGPL-3.0）收编并保留头部
  版权；url-policy/approval 为 MIT 上游语义蒸馏；自更新/设计工具/设置分区 client 半区为本仓撰写。
  分发或提供网络服务须遵守 AGPL-3.0 第 13 条；企业若需闭源商用请另洽 caob23 作者许可。
- 安装形态决策与上游 SHA 基线另见仓库根 `NOTICE.md` 与 `upstream-baseline.json`。
