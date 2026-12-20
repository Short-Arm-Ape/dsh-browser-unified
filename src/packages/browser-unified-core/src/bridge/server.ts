/**
 * Vendored from @caob23/dsh-browser-control v1.0.7 (AGPL-3.0), file src/server.ts.
 * Part of the AGPL-3.0-licensed browser-unified-core merge; two mechanical
 * adaptations for this package's NodeNext emit: the internal import was
 * rewritten to './ws.js', and `import type net` became a namespace import.
 * Upstream: https://github.com/caob23/dsh-browser-control
 *
 * 2026-10-10：并入上游 **v1.0.8**（`43e6325`，同 AGPL-3.0）的安全强化 —— WebSocket
 * 升级加 `Host` 回环校验与 `Origin` 校验（挡 DNS-rebinding 与网页直接拨号）、HTTP 面
 * 鉴权接受 `Authorization: Bearer` / `X-Token` / `?token=` 并用 `timingSafeEqual`、
 * 状态页不再把 token 内嵌进 HTML（改 sessionStorage + 现问）。我们保留的差异：
 * ① `guardCommand` 策略钩子（X18）；② 空 token = 不校验的向后兼容；③ `/api/status`
 * 仍对**回环来源**回显 CORS（GUI 设置页的只读探测依赖它，`ACAO: *` 已收窄成回环回显）。
 *
 * Local WebSocket+HTTP bridge between one browser extension and dsh. The
 * extension connects OUT to `ws://127.0.0.1:<port>/ws?token=...`, so no
 * native-messaging host or registry setup exists; dsh drives commands through
 * {@link BridgeServer.execute} and reads link state through {@link BridgeServer.status}.
 * A small HTTP face (`/api/status`, `/api/command`, `/api/cleanup`, `/`) keeps
 * the bridge usable from curl while the server runs.
 *
 * Wire protocol (text frames, one JSON object each):
 * - extension → server: `{type:'hello',…}`, `{type:'pong',t}`, `{type:'result',id,ok,result?|error}`
 * - server → extension: `{type:'ping',t}`, `{type:'command',id,command,params}`
 *
 * Command names (sent in `command`) include: `ping`, `browser.info`, `tabs.list/open/close/activate`,
 * `nav`, `eval`, `content`, `find`, `click`, `input`, `press`, `scroll`, `snapshot`, `screenshot`,
 * `wait`, `dialog`, `console.log`, `network.log`, `network.clear`, `pdf`, `emulate`.
 * @module @deepseek-ai/dsh-browser-bridge/server
 */

import http from 'node:http'
import type * as net from 'node:net'
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { encodeCloseFrame, encodeControlFrame, encodeTextFrame, FrameReader } from './ws.js'
import { BridgeError, classify } from '../errors.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/**
 * 本桥说的线协议版本。与包版本分开：扩展新一个补丁版照样能用，但**帧契约不同**就必须亮灯。
 * （与上游 v1.0.9 的 `protocol` 字段同口径；我们没有该字段的旧扩展一律按 v1 兼容处理。）
 */
export const BRIDGE_PROTOCOL_VERSION = 2
/** Per-command ceiling when the caller passes none. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000
/** Hard ceiling accepted from callers; longer waits cannot be expressed. */
export const MAX_COMMAND_TIMEOUT_MS = 300_000
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024

/** Identity the extension announces right after the handshake completes. */
export interface BridgeHello {
  readonly client: string
  readonly version: string
  readonly browser: { readonly name: string; readonly version: string; readonly ua: string }
  /**
   * Extension id (`chrome.runtime.id`), when the extension reports it.
   *
   * 这是桥唯一能拿到"扩展是谁"的稳定标识 —— 浏览器侧没有"我在哪个 profile"的接口，
   * 更读不了 `edge://version`（scheme 被拦），所以插件要拿这个 id 去磁盘上
   * 反查"哪个 profile 装了它"。旧版扩展不带此字段，故可选。
   */
  readonly extensionId?: string
  /** 扩展声明的帧契约版本；缺失＝0（早于版本协商的扩展）。 */
  readonly protocol?: number
  /**
   * v2：扩展实例 id（一次安装一份，落在 chrome.storage.local）。
   * 归属表按 instanceId 记账；不等于 extensionId。
   * 旧扩展不带此字段时，桥会按 extensionId+端口造临时 id（见 normalizeHello）。
   */
  readonly instanceId?: string
  /** v2：hello 时扩展申报的窗口列表，供首轮认领。 */
  readonly windows?: ReadonlyArray<{ readonly id: number; readonly focused?: boolean }>
  /** v2：instanceId 是否由桥侧合成（旧扩展降级）。 */
  readonly instanceIdSynthetic?: boolean
}

/** Snapshot of the link and in-flight work, served verbatim on `/api/status`. */
export interface BridgeServerStatus {
  readonly listening: boolean
  readonly port: number | undefined
  readonly extensionConnected: boolean
  readonly connectedAt: string | undefined
  readonly hello: BridgeHello | undefined
  /** 本桥说的协议版本。 */
  readonly bridgeProtocol: number
  /** 扩展声明的协议版本；缺失/0 ＝ 早于版本协商。 */
  readonly extensionProtocol: number
  /** 两边帧契约是否对得上；对不上时 `protocolNote` 说明原因。 */
  readonly protocolCompatible: boolean
  readonly protocolNote: string | null
  /**
   * v0.12 L2：旧扩展（protocol < 2）连上 v2 桥时的降级标记。
   * single-bridge = 单桥可用，但不能并行驱动两个窗口（DESIGN 5.3 / A7）。
   */
  readonly degraded: 'single-bridge' | null
  readonly pendingCommands: number
  readonly lastError: string | undefined
  /**
   * 握手被拒的计数（2026-11-18 加）。诊断「扩展为什么没连上」的第一手证据：
   * 「扩展拨过桥但 token 不对」与「扩展根本没来」是两件完全不同的事，而它们的症状
   * 一模一样 —— 都是 `extension_offline`。以前这个区分只存在于日志行里，模型与状态面
   * 都读不到，于是只能猜「是不是没装」。
   */
  readonly handshakeRejects: {
    readonly badToken: number
    readonly badHost: number
    readonly badOrigin: number
    readonly lastReason: 'bad-token' | 'bad-host' | 'bad-origin' | undefined
    readonly lastAt: string | undefined
  }
  /**
   * 最近一次成功的 `hello`（含到达时刻）。`hello` 字段在断开时会被清空，于是
   * 「从来没连上过」与「连上过又断了」在状态面上长得一模一样；这里把历史留住。
   */
  readonly lastHello: (BridgeHello & { readonly at: string }) | undefined
  /** 最近一次扩展断开（或桥主动换链路）的时刻。 */
  readonly lastDisconnectAt: string | undefined
  /**
   * Token 还是内置默认值（`dsh-local`）或短于 16 字符 —— 状态面据此标红，
   * 因为**回环绑定不是边界，token 才是**（上游 v1.0.8 的口径）。
   */
  readonly insecureToken: boolean
  /** 运行中**正在生效**的策略快照（来自 `BridgeServerOptions.describePolicy`）；没提供就是 undefined。 */
  readonly policy?: Record<string, unknown>
}

/** Caller controls for one {@link BridgeServer.execute} round-trip. */
export interface BridgeExecuteOptions {
  /** Fail the command after this many milliseconds; defaults to 60s, capped at 300s. */
  readonly timeoutMs?: number
  /** Cancellation from the tool execution; aborting fails the in-flight command. */
  readonly signal?: AbortSignal
}

/** What {@link BridgeServer.cleanup} removed. */
export interface CleanupResult {
  /** Files deleted directly inside the screenshots directory. */
  readonly shotsRemoved: number
  /** Scratch files deleted (agent temp scripts/artifacts matched by convention). */
  readonly scratchRemoved: readonly string[]
}

interface PendingEntry {
  readonly command: string
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  onAbort?: () => void
}

export interface BridgeServerOptions {
  readonly port: number
  readonly token: string
  /** Directory whose direct contents `cleanup()` clears; created on demand. */
  readonly shotsDir: string
  /** Directory scanned for agent scratch files by `cleanup()`; defaults to the process working directory. */
  readonly scratchDir?: string
  /** Optional line logger for lifecycle diagnostics. */
  readonly log?: (line: string) => void
  /**
   * Optional policy hook for the HTTP command face (`POST /api/command`).
   *
   * 为什么需要它（X18，2026-10-10）：WS 面向扩展；宿主工具走 `GuardedBridge`（导航过
   * `UrlPolicy`）＋工具层的"已开标签页红线"；而 **HTTP 命令面**是第三条通道
   * （同伴件的 browser_frames / browser_frame_eval 就走它），它此前**完全不过策略** ——
   * 等于"带 token 就能对任意标签页 eval / nav"。这个钩子让宿主把策略接回来。
   * @returns 拒绝原因（非空字符串即拒绝 → HTTP 403）；undefined 表示放行。
   */
  readonly guardCommand?: (command: string, params: Record<string, unknown>) => string | undefined | Promise<string | undefined>
  /**
   * Optional read-only "what is in force right now" snapshot for the status face.
   *
   * 为什么需要它（2026-10-17）：设置页里存下来的值 ≠ 运行中生效的值 —— 改完没重启时两者会
   * 不一致，而设置页原来只能显示"存下来的"，于是用户看到"已开启"、实际仍被拒（`WEB_DSH_DISABLED`）。
   * 让桥把**生效值**一起吐出来，设置页就能把差异显式标出来（"改动需重启才生效"），
   * 而不用靠人猜。
   *
   * 只放只读、非机密的字段（策略开关与名单）；调用方必须容错：抛错就当没有。
   */
  readonly describePolicy?: () => Record<string, unknown> | undefined
  /** 本机插件版本（设置页「检查更新」拿它和最新发布比）。 */
  readonly pluginVersion?: string
}

/**
 * 校验并规范化扩展发来的 `hello` 帧。
 *
 * **为什么单独抽出来（2026-10-17 实测发现）**：这段原来内联在 WS 消息处理里、逐字段手抄，
 * 抄的时候**漏了 `protocol`** —— 于是 `extensionProtocol` 恒为 0。扩展明明在 hello 里声明了
 * `protocol: 1`（rig 里 hello 帧也确实是 1），桥却在落库时把它丢了，协议协商从来没真正生效过。
 * 手抄字段这种活最容易漏，所以抽成纯函数并单测。
 */
export function normalizeHello(msg: Record<string, unknown>, options: { port?: number } = {}): BridgeHello {
  const browser = (msg.browser ?? { name: 'unknown', version: 'unknown', ua: '' }) as BridgeHello['browser']
  const protocol = typeof msg.protocol === 'number' && Number.isFinite(msg.protocol) && msg.protocol >= 0
    ? Math.trunc(msg.protocol)
    : undefined
  const extensionId = typeof msg.extensionId === 'string' && msg.extensionId.length > 0 ? msg.extensionId : undefined
  let instanceId = typeof msg.instanceId === 'string' && msg.instanceId.length > 0 ? msg.instanceId : undefined
  let instanceIdSynthetic = false
  // 旧扩展没有 instanceId ⇒ 按 extensionId + 端口造临时 id（DESIGN §5.1）。
  if (instanceId === undefined) {
    const portPart = typeof options.port === 'number' ? String(options.port) : 'unknown-port'
    instanceId = `legacy:${extensionId ?? 'unknown'}:${portPart}`
    instanceIdSynthetic = true
  }
  const windowsRaw = Array.isArray(msg.windows) ? msg.windows : undefined
  const windows = windowsRaw === undefined ? undefined : windowsRaw
    .map((entry) => {
      if (entry === null || typeof entry !== 'object') return undefined
      const id = Number((entry as { id?: unknown }).id)
      if (!Number.isInteger(id)) return undefined
      const focused = (entry as { focused?: unknown }).focused
      return {
        id,
        ...(typeof focused === 'boolean' ? { focused } : {}),
      }
    })
    .filter((entry): entry is { id: number; focused?: boolean } => entry !== undefined)
  return {
    client: typeof msg.client === 'string' ? msg.client : 'unknown',
    version: typeof msg.version === 'string' ? msg.version : 'unknown',
    browser,
    ...(protocol === undefined ? {} : { protocol }),
    ...(extensionId === undefined ? {} : { extensionId }),
    instanceId,
    ...(instanceIdSynthetic ? { instanceIdSynthetic: true } : {}),
    ...(windows !== undefined && windows.length > 0 ? { windows } : {}),
  }
}

/** DESIGN §5.3 单桥降级文案（A7 验收要同时看见 degraded + protocolNote）。 */
export const SINGLE_BRIDGE_PROTOCOL_NOTE =
  '扩展协议 v1：只支持单桥。第二个桥连上来会把第一个顶掉（这是浏览器侧行为，不是桥的策略）。要并行驱动两个窗口，请升级扩展包到支持 v2 的版本。'


/** Agent scratch-file convention: `__name.mjs`-style temp artifacts at the top level only. */
const SCRATCH_FILE_PATTERN = /^__[^/\\]+\.(mjs|cjs|js|png|jpg|jpeg)$/i

/**
 * 截图目录里算「本插件产物」的扩展名。
 *
 * 以前这里**清空目录里的一切文件**：`shotsDir` 一旦被指到一个真实目录（用户手填、
 * 或配成工作目录），`/api/cleanup` 就把里面的东西全删了。产物只有这几种，
 * 其余一律不动（2026-10-31 审计：无扩展名过滤）。
 */
const ARTIFACT_FILE_PATTERN = /\.(png|jpe?g|webp|pdf|svg)$/i

/**
 * Clear generated artifacts. Only the top level of each location is touched;
 * nested trees stay untouched.
 * @param options - `shotsDir` loses direct file children that look like our
 *   artifacts (png/jpeg/webp/pdf/svg); anything else there is left alone.
 *   `scratchDir` defaults to the process working directory and loses only
 *   scratch-named files.
 * @returns counts and names of what was removed.
 */
export async function cleanupArtifacts(options: { shotsDir: string; scratchDir?: string }): Promise<CleanupResult> {
	await mkdir(options.shotsDir, { recursive: true })
	const shotsEntries = await readdir(options.shotsDir, { withFileTypes: true })
	let shotsRemoved = 0
	for (const entry of shotsEntries) {
		if (!entry.isFile() || !ARTIFACT_FILE_PATTERN.test(entry.name)) continue
		await rm(path.join(options.shotsDir, entry.name))
		shotsRemoved += 1
	}
	const scratchDir = options.scratchDir ?? process.cwd()
	const scratchEntries = await readdir(scratchDir, { withFileTypes: true }).catch(() => [])
	const scratchRemoved: string[] = []
	for (const entry of scratchEntries) {
		if (!entry.isFile() || !SCRATCH_FILE_PATTERN.test(entry.name)) continue
		await rm(path.join(scratchDir, entry.name))
		scratchRemoved.push(entry.name)
	}
	return { shotsRemoved, scratchRemoved }
}

/**
 * One live bridge endpoint. Start/stop may cycle repeatedly on one instance;
 * a fresh listener is built per start so a changed config reuses the class
 * without re-allocation concerns. Exactly one extension link is held at a
 * time; a newer WebSocket replaces the older one.
 */
export class BridgeServer {
  private readonly options: BridgeServerOptions
  private httpServer: http.Server | undefined
  private clientSocket: net.Socket | undefined
  private hello: BridgeHello | undefined
  private connectedAt: Date | undefined
  /** 握手被拒的计数与最后一次原因（供状态面/诊断读，不参与任何判定）。 */
  private readonly handshakeRejects = {
    badToken: 0,
    badHost: 0,
    badOrigin: 0,
    lastReason: undefined as 'bad-token' | 'bad-host' | 'bad-origin' | undefined,
    lastAt: undefined as string | undefined,
  }
  /** 最近一次成功的 hello（断开不清空 —— 那正是它存在的理由）。 */
  private lastHello: (BridgeHello & { readonly at: string }) | undefined
  private lastDisconnectAt: Date | undefined
  private readonly pending = new Map<string, PendingEntry>()
  private lastError: string | undefined
  private continuationRemainder = ''
  private continuationOpen = false

  constructor(options: BridgeServerOptions) {
    this.options = options
  }

  /** Current link state, also served verbatim as `/api/status`. */
  get status(): BridgeServerStatus {
    // 生效值快照：读失败就当没有（状态面不能因为策略探针抛错而挂掉）
    let policy: Record<string, unknown> | undefined
    try {
      policy = this.options.describePolicy?.()
    } catch {
      policy = undefined
    }
    return {
      listening: this.httpServer !== undefined,
      port: this.httpServer !== undefined ? this.options.port : undefined,
      extensionConnected: this.clientSocket !== undefined,
      connectedAt: this.connectedAt?.toISOString(),
      hello: this.hello,
      bridgeProtocol: BRIDGE_PROTOCOL_VERSION,
      extensionProtocol: this.hello?.protocol ?? 0,
      protocolCompatible: this.protocolNote === null,
      protocolNote: this.protocolNote,
      degraded: this.degradedMode,
      pendingCommands: this.pending.size,
      lastError: this.lastError,
      handshakeRejects: { ...this.handshakeRejects },
      lastHello: this.lastHello,
      lastDisconnectAt: this.lastDisconnectAt?.toISOString(),
      insecureToken: isWeakToken(this.options.token ?? ''),
      ...(typeof this.options.pluginVersion === 'string' ? { pluginVersion: this.options.pluginVersion } : {}),
      policy,
    }
  }

  /** Bind `127.0.0.1:<port>` and start accepting the extension plus HTTP calls. */
  async start(): Promise<void> {
    if (this.httpServer !== undefined) return
    const server = http.createServer((req, res) => {
      try {
        this.handleHttp(req, res)
      } catch (error) {
        this.log(`http handler failed: ${errorMessage(error)}`)
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'internal error' }))
      }
    })
    server.on('upgrade', (req, socket) => {
      try {
        this.handleUpgrade(req, socket as net.Socket)
      } catch (error) {
        this.log(`upgrade failed: ${errorMessage(error)}`)
        socket.destroy()
      }
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        this.lastError = errorMessage(error)
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(this.options.port, '127.0.0.1')
    })
    this.httpServer = server
    this.log(`listening on ws://127.0.0.1:${this.options.port}/ws`)
    if (isWeakToken(this.options.token ?? '')) {
      // 告警而非拒绝启动（上游 v1.0.8 同口径）：拒绝启动会让所有现存配对当场断连。
      this.log('warning: bridge token is the built-in default or shorter than 16 chars — the token is the only real boundary; set a strong one in the bridge config')
    }
  }

  /** Close the extension link, fail every pending command, and release the port. Idempotent. */
  async stop(): Promise<void> {
    const server = this.httpServer
    if (server === undefined) return
    this.httpServer = undefined
    this.closeClientSocket(1001, 'server stopping')
    this.failAllPending(new Error('browser-bridge stopped'))
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    this.log('stopped')
  }

  /**
   * Send one command to the connected extension and await its result.
   * Throws while no extension is linked; the rejection message names the fix.
   */
  async execute(command: string, params: Record<string, unknown>, options: BridgeExecuteOptions = {}): Promise<unknown> {
    const socket = this.clientSocket
    if (socket === undefined) {
      throw classify(command, new Error('no browser extension connected — open the browser that has the DSH Browser Control extension installed'))
    }
    const timeoutMs = Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1, options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS))
    const signal = options.signal
    if (signal?.aborted) throw new Error(`browser command cancelled before send: ${command}`)
    const id = randomUUID()
    const entry: PendingEntry = {
      command,
      resolve: () => {},
      reject: () => {},
      timer: setTimeout(() => {
        if (!this.pending.delete(id)) return
        entry.reject(new Error(`browser command timed out after ${timeoutMs}ms: ${command}`))
      }, timeoutMs),
    }
    const result = new Promise<unknown>((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })
    if (signal !== undefined) {
      entry.onAbort = (): void => {
        if (!this.pending.delete(id)) return
        entry.reject(new Error(`browser command cancelled while in flight: ${command}`))
      }
      signal.addEventListener('abort', entry.onAbort, { once: true })
    }
    this.pending.set(id, entry)
    this.log(`-> ${command} (${id})`)
    socket.write(encodeTextFrame(JSON.stringify({ type: 'command', id, command, params })))
    try {
      return await result
    } catch (error) {
      // 单一收口：这行以上的失败全是链路/扩展类失败，调用方需要知道"页面是不是可能已经被改了"。
      // 见 ../errors.ts；插件壳那层还会再包一次（classify 幂等，code 不会被洗掉）。
      throw classify(command, error)
    } finally {
      clearTimeout(entry.timer)
      if (entry.onAbort !== undefined && signal !== undefined) signal.removeEventListener('abort', entry.onAbort)
    }
  }

  /**
   * Delete generated screenshots and agent scratch files via
   * {@link cleanupArtifacts} using this server's configured directories.
   */
  async cleanup(): Promise<CleanupResult> {
    const result = await cleanupArtifacts({
      shotsDir: this.options.shotsDir,
      ...(this.options.scratchDir === undefined ? {} : { scratchDir: this.options.scratchDir }),
    })
    this.log(`cleanup: ${result.shotsRemoved} screenshot(s), ${result.scratchRemoved.length} scratch file(s)`)
    return result
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  /**
   * 协议不匹配的说明，或 null（能对话）。**声明 0/缺失的老扩展按 v1 兼容处理**：
   * 它能答本桥发过的每一条命令，为了一处形式上的缺口把可用装置判死并不值得。
   */
  private get degradedMode(): 'single-bridge' | null {
    if (this.hello === undefined) return null
    const theirs = this.hello.protocol ?? 0
    // protocol 缺失或 < 2：单桥降级（DESIGN §5.3）。桥仍提供服务，只是不能并行。
    if (theirs < 2) return 'single-bridge'
    return null
  }

  private get protocolNote(): string | null {
    if (this.hello === undefined) return null
    const theirs = this.hello.protocol ?? 0
    if (theirs > BRIDGE_PROTOCOL_VERSION) {
      return `扩展声明协议 v${theirs}，本桥只支持到 v${BRIDGE_PROTOCOL_VERSION} —— 请升级 dsh 插件，否则新命令会报「未知命令」`
    }
    if (theirs < 2) {
      const synthetic = this.hello.instanceIdSynthetic === true
        ? '（旧扩展未带 instanceId，桥已按 extensionId+端口合成临时 id。）'
        : ''
      return SINGLE_BRIDGE_PROTOCOL_NOTE + synthetic
    }
    return null
  }

  /* ------------------------------------------------------------- HTTP face */

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const origin = String(req.headers.origin ?? '')
    // 安全（2026-11-01 审计第 1 条）：HTTP 面以前只靠 CORS 挡「网页读响应」，
    // 但 CORS 挡不住 **DNS-rebinding** —— 攻击者域名解析回 127.0.0.1 时，浏览器认为
    // 目标与自己同源（用的是攻击者的域名做同源判定），请求照发、响应照给，唯一破绽是
    // `Host` 头写着那个域名。而 `/api/status` 免 token ⇒ 一次重绑定就能读到完整策略快照
    // （允许/拒绝名单、配对目录、扩展版本、token 是否弱）。WS 握手早就有这两道，这里补上同一口径：
    // `Host` 必须回环，`Origin` 必须不是网页来源。token 只回答「谁发的」，不回答「页面凭什么发」。
    const host = String(req.headers.host ?? '')
    if (!isLoopbackHost(host)) {
      this.log(`http rejected: host ${host}`)
      this.respondJson(res, 403, { ok: false, error: 'forbidden: Host must be a loopback name (127.0.0.1 / localhost / [::1])' })
      return
    }
    if (!isTrustedRequestOrigin(origin)) {
      this.log(`http rejected: origin ${origin}`)
      this.respondJson(res, 403, { ok: false, error: 'forbidden: Origin must be loopback or an extension scheme' })
      return
    }
    if (req.method === 'OPTIONS') {
      // 2026-10-10（上游 v1.0.8 口径）：预检不再回任何 CORS 头。网页想发 JSON POST 必先
      // 过预检，预检不给 ACAO ⇒ 真请求根本不会发出。只读的 `/api/status` 是简单 GET，
      // 不经过预检，它的跨域可读性由 respondJson 的**回环来源回显**负责（GUI 探测靠那条）。
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      this.respondJson(
        res,
        200,
        {
          ok: true,
          ...this.status,
          wsUrl: `ws://127.0.0.1:${this.options.port}/ws`,
          shotsDir: path.resolve(this.options.shotsDir),
        },
        { corsOrigin: loopbackCorsOrigin(origin) },
      )
      return
    }
    if (url.pathname === '/api/cleanup' && req.method === 'POST') {
      // 安全（2026-09-25）：写操作必须带 token（以前任意网页都能触发清理）。
      if (!this.authorized(req, url)) {
        this.rejectUnauthenticated(res, 'POST /api/cleanup')
        return
      }
      void this.cleanup().then(
        (result) => this.respondJson(res, 200, { ok: true, ...result }),
        (error) => this.respondJson(res, 500, { ok: false, error: errorMessage(error) }),
      )
      return
    }
    if (url.pathname === '/api/command' && req.method === 'POST') {
      // 安全（2026-09-25，重要）：该端点能执行任意桥命令（含 eval），以前既不校验 token
      // 又回 `ACAO: *` ⇒ 任意网页都能驱动这台已登录的浏览器。两道一起收。
      if (!this.authorized(req, url)) {
        this.rejectUnauthenticated(res, 'POST /api/command')
        return
      }
      this.handleCommandRequest(req, res)
      return
    }
    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(statusPageHtml(this.options.port))
      return
    }
    this.respondJson(res, 404, { ok: false, error: `no route: ${req.method} ${url.pathname}` })
  }

  /**
   * 请求是否携带桥的 token —— 与 WebSocket 升级同一个凭据。接受三种形式：
   * `Authorization: Bearer <token>`、`X-Token` / `X-DSH-Token: <token>`、`?token=<token>`
   * （查询串形式留给 curl 与状态页）。
   *
   * 空 token 视为不校验：配置显式关掉 token 时保持旧行为（本仓库相对上游的差异点）。
   * @returns 凭据是否有效。
   */
  private authorized(req: http.IncomingMessage, url: URL): boolean {
    const authorization = req.headers.authorization
    const header = typeof authorization === 'string' && /^bearer\s+/i.test(authorization)
      ? authorization.replace(/^bearer\s+/i, '')
      : typeof req.headers['x-token'] === 'string'
        ? (req.headers['x-token'] as string)
        : typeof req.headers['x-dsh-token'] === 'string'
          ? (req.headers['x-dsh-token'] as string)
          : ''
    const presented = header.length > 0 ? header : (url.searchParams.get('token') ?? '')
    return tokenMatches(presented, this.options.token ?? '')
  }

  private rejectUnauthenticated(res: http.ServerResponse, route: string): void {
    this.log(`http ${route}: rejected (missing or wrong token)`)
    this.respondJson(res, 401, {
      ok: false,
      error: 'unauthorized: pass the bridge token as "Authorization: Bearer <token>", "X-Token: <token>" or ?token=<token>',
    })
  }

  /**
   * 唯一的 JSON 出口。默认**不发任何 CORS 头**；只有显式给出 `corsOrigin`
   * （只在 `/api/status` 且来源是回环时）才回显该来源。
   */
  private respondJson(
    res: http.ServerResponse,
    statusCode: number,
    body: unknown,
    options: { corsOrigin?: string | undefined } = {},
  ): void {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    }
    if (options.corsOrigin !== undefined && options.corsOrigin.length > 0) {
      headers['Access-Control-Allow-Origin'] = options.corsOrigin
      headers.Vary = 'Origin'
    }
    res.writeHead(statusCode, headers)
    res.end(JSON.stringify(body))
  }

  private handleCommandRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = []
    let size = 0
    let aborted = false
    req.on('data', (chunk: Buffer) => {
      if (aborted) return // keep discarding so the client sees the 413 instead of a reset
      size += chunk.length
      if (size > MAX_HTTP_BODY_BYTES) {
        aborted = true
        chunks.length = 0
        this.respondJson(res, 413, { ok: false, error: 'body too large' })
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (aborted) return
      let parsed: { command?: unknown; params?: unknown; timeoutMs?: unknown }
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed
      } catch (error) {
        this.respondJson(res, 400, { ok: false, error: `invalid JSON body: ${errorMessage(error)}` })
        return
      }
      if (typeof parsed.command !== 'string' || parsed.command.length === 0) {
        this.respondJson(res, 400, { ok: false, error: 'body must be {"command": "...", "params": {...}}' })
        return
      }
      const timeoutMs = typeof parsed.timeoutMs === 'number' ? parsed.timeoutMs : undefined
      const params = (parsed.params ?? {}) as Record<string, unknown>
      // X18：HTTP 命令面也要过宿主策略（hook 由插件注入；缺省=不拦，保持旧行为）。
      const guard = this.options.guardCommand
      if (guard !== undefined) {
        void Promise.resolve()
          .then(() => guard(parsed.command as string, params))
          .catch((error: unknown) => `guardCommand 抛错：${errorMessage(error)}`)
          .then((reason) => {
            if (typeof reason === 'string' && reason.length > 0) {
              this.log(`[bridge] /api/command 被策略拒绝：${parsed.command} — ${reason}`)
              this.respondJson(res, 403, { ok: false, error: `blocked: ${reason}` })
              return
            }
            this.execute(parsed.command as string, params, timeoutMs === undefined ? {} : { timeoutMs }).then(
              (result) => this.respondJson(res, 200, { ok: true, result }),
              (error) => {
                const { status, body } = this.errorResponse(error)
                this.respondJson(res, status, body)
              },
            )
          })
        return
      }
      this.execute(parsed.command, params, timeoutMs === undefined ? {} : { timeoutMs }).then(
        (result) => this.respondJson(res, 200, { ok: true, result }),
        (error) => {
          const { status, body } = this.errorResponse(error)
          this.respondJson(res, status, body)
        },
      )
    })
  }

  /**
   * 失败 → HTTP 响应。有 {@link BridgeError} 时按 `code` 给状态码（不再靠 message 前缀猜），
   * 并把 `code` / `effectState` / `hint` 一并交出去 —— HTTP 面本来就是给脚本/curl 用的，
   * 结构化字段在这里**读得到**（模型面只能读 message，那是另一条路径，见 errors.ts 的注释）。
   */
  private errorResponse(error: unknown): { status: number; body: Record<string, unknown> } {
    const message = errorMessage(error)
    if (error instanceof BridgeError) {
      const status = error.code === 'extension_offline' || error.code === 'bridge_disabled' ? 503
        : error.code === 'policy_blocked' ? 403
          : error.code === 'command_timeout' ? 504
            : 502
      return { status, body: { ...error.toJSON() } }
    }
    return { status: message.startsWith('no browser extension') ? 503 : 502, body: { ok: false, error: message } }
  }

  /* ------------------------------------------------------- websocket link */

  private handleUpgrade(req: http.IncomingMessage, socket: net.Socket): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    if (!tokenMatches(url.searchParams.get('token') ?? '', this.options.token ?? '')) {
      this.log('websocket rejected: bad token')
      this.noteHandshakeReject('bad-token')
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    // 2026-10-10（上游 v1.0.8）：WS 握手不受 CORS 约束 —— 网页只要拿到 token 就能直接
    // 拨 127.0.0.1。`Host` 必须是回环（挡 DNS-rebinding：公网域名解析回 127.0.0.1），
    // `Origin` 必须不是网页来源（扩展 scheme 与不带 Origin 的本机客户端放行）。
    if (!isLoopbackHost(String(req.headers.host ?? ''))) {
      this.log(`websocket rejected: host ${String(req.headers.host ?? '')}`)
      this.noteHandshakeReject('bad-host')
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    const upgradeOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : ''
    if (!isTrustedRequestOrigin(upgradeOrigin)) {
      this.log(`websocket rejected: origin ${upgradeOrigin}`)
      this.noteHandshakeReject('bad-origin')
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    )
    this.closeClientSocket(1000, 'replaced by a newer connection')
    this.clientSocket = socket
    this.hello = undefined
    this.connectedAt = new Date()
    this.continuationRemainder = ''
    this.continuationOpen = false
    this.log(`extension connected from ${socket.remoteAddress}:${socket.remotePort}`)
    const reader = new FrameReader()
    // 2026-11-01 审计第 3 条：**每条链路只处理自己的事件**。新连接会把旧连接换掉（见上方的
    // `closeClientSocket('replaced…')`），但旧 socket 的 `error`/`data` 在换掉之后仍会来
    // （EPIPE、内核缓冲里剩下的半帧）。以前这两个回调不认身份，一律走 `closeClientSocket` ——
    // 于是旧连接的报错会拆掉**新**连接，并把新连接上在途的命令全判成 `link_lost`。
    // `close` 早就有这道守卫，这里补齐另外两个。
    socket.on('data', (chunk: Buffer) => {
      if (this.clientSocket !== socket) {
        socket.destroy()
        return
      }
      reader.push(chunk)
      try {
        reader.drain((frame) => this.handleFrame(frame))
      } catch (error) {
        this.log(`protocol error: ${errorMessage(error)}`)
        this.lastError = errorMessage(error)
        this.closeClientSocket(1002, 'protocol error')
      }
    })
    socket.on('error', (error) => {
      this.logVerbose(`socket error: ${errorMessage(error)}`)
      if (this.clientSocket !== socket) {
        socket.destroy()
        return
      }
      this.closeClientSocket(1011, 'server error')
    })
    socket.on('close', () => {
      if (this.clientSocket !== socket) return
      this.closeClientSocket(1000, '')
    })
    // 2026-11-01 自查（顺带发现，不在审计清单里）：**对端走掉只会先发 `end`，不会发 `close`**。
    // `http.Server` 的升级 socket 是 `allowHalfOpen: true`（Node 为了让 keep-alive 请求收完），
    // 所以扩展的 SW 被回收 / 浏览器关闭时，这台机器只收到 FIN ⇒ `end`，而 `close` 要等我们自己
    // 也把写端关掉 —— 我们没关。结果：`extensionConnected` 永远 true、状态面报「已连接」，
    // 之后的命令全部熬到 60 秒超时，而不是当场说「扩展掉了」。这里把 `end` 也当成掉线。
    socket.on('end', () => {
      if (this.clientSocket !== socket) return
      this.closeClientSocket(1000, 'extension closed the connection')
    })
  }

  private handleFrame(frame: { fin: boolean; opcode: number; payload: Buffer }): void {
    switch (frame.opcode) {
      case 0x1:
      case 0x0:
        this.handleText(frame.payload.toString('utf8'), frame.fin, frame.opcode)
        return
      case 0x8:
        this.closeClientSocket(1000, '')
        return
      case 0x9:
        this.clientSocket?.write(encodeControlFrame(0xA, frame.payload))
        return
      default:
        return // pong or binary: nothing to do
    }
  }

  private handleText(text: string, fin: boolean, opcode: number): void {
    if (opcode === 0x0 && !this.continuationOpen) return // stray continuation
    if (opcode === 0x1) this.continuationRemainder = ''
    this.continuationOpen = opcode === 0x0 || !fin
    this.continuationRemainder += text
    if (!fin) return
    const full = this.continuationRemainder
    this.continuationRemainder = ''
    this.continuationOpen = false
    let msg: { type?: unknown; id?: unknown; ok?: unknown; result?: unknown; error?: unknown; t?: unknown; client?: unknown; version?: unknown; browser?: unknown; extensionId?: unknown }
    try {
      msg = JSON.parse(full) as typeof msg
    } catch {
      this.logVerbose('dropped a non-JSON extension message')
      return
    }
    if (msg.type === 'hello') {
      this.hello = normalizeHello(msg as unknown as Record<string, unknown>, { port: this.options.port })
      // 历史留档：断开后 `hello` 变 undefined，但"曾经连上过什么版本"是诊断
      // 「升级扩展后没生效」「连上过又掉了」的唯一依据。
      this.lastHello = { ...this.hello, at: new Date().toISOString() }
      this.log(`hello: client=${this.hello.client} v${this.hello.version} browser=${this.hello.browser.name} ${this.hello.browser.version}`
        + `${this.hello.extensionId !== undefined ? ` id=${this.hello.extensionId}` : ''}`
        + ` protocol=${this.hello.protocol ?? 0} instanceId=${this.hello.instanceId ?? '?'}`
        + `${this.degradedMode !== null ? ` degraded=${this.degradedMode}` : ''}`)
      return
    }
    if (msg.type === 'pong') return
    if (msg.type === 'result' && typeof msg.id === 'string') {
      const entry = this.pending.get(msg.id)
      if (entry === undefined) {
        this.logVerbose(`result for unknown id ${msg.id}`)
        return
      }
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.ok === true) entry.resolve(msg.result)
      else entry.reject(new Error(typeof msg.error === 'string' && msg.error.length > 0 ? msg.error : 'unknown extension error'))
    }
  }

  private closeClientSocket(code: number, reason: string): void {
    const socket = this.clientSocket
    if (socket === undefined) return
    this.clientSocket = undefined
    this.hello = undefined
    this.connectedAt = undefined
    this.lastDisconnectAt = new Date()
    this.failAllPending(new Error('the browser extension disconnected mid-command'))
    try {
      socket.write(encodeCloseFrame(code, reason))
      socket.end()
      setTimeout(() => socket.destroy(), 500).unref()
    } catch {
      socket.destroy()
    }
    if (reason.length > 0) this.log(`extension disconnected (${reason})`)
  }

  private failAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  /**
   * 记一次握手被拒。**只计数**，不做任何判定 —— 它回答的是「扩展到底有没有来拨过」，
   * 与「来了但被拦」（token/host/origin）这两件事必须能分开，因为修法完全不同。
   */
  private noteHandshakeReject(reason: 'bad-token' | 'bad-host' | 'bad-origin'): void {
    if (reason === 'bad-token') this.handshakeRejects.badToken += 1
    else if (reason === 'bad-host') this.handshakeRejects.badHost += 1
    else this.handshakeRejects.badOrigin += 1
    this.handshakeRejects.lastReason = reason
    this.handshakeRejects.lastAt = new Date().toISOString()
  }

  private logVerbose(line: string): void {
    // Verbose chatter stays available under the same line logger; lifecycle logs matter most.
    this.options.log?.(line)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 常量时间比较 token：只有"长度不同"会泄露。空 `expected` 视为不校验 —— 配置显式
 * 关掉 token 时保留旧行为（本仓库相对上游 v1.0.8 的差异点；上游则一律要求相等）。
 * @param presented - 请求携带的凭据。
 * @param expected - 配置里的 token。
 * @returns 是否匹配。
 */
function tokenMatches(presented: string, expected: string): boolean {
  if (expected.length === 0) return true
  const a = Buffer.from(presented, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Token 是内置默认值或短于 16 字符 ⇒ 状态面标红、启动时告警（不拒绝启动）。 */
function isWeakToken(token: string): boolean {
  return token === 'dsh-local' || token.length < 16
}

/**
 * `Host` 必须指向本机回环地址。这是挡 DNS-rebinding 的那一半：公网域名解析回
 * 127.0.0.1 时，浏览器发来的 `Host` 是那个域名而不是回环名。
 * @param host - 请求的 `Host` 头（含端口）。
 * @returns 是否为回环主机名。
 */
function isLoopbackHost(host: string): boolean {
  const withoutPort = host.replace(/:\d+$/, '')
  return withoutPort === '127.0.0.1' || withoutPort === 'localhost' || withoutPort === '[::1]' || withoutPort === '::1'
}

/**
 * 「这个来源能不能驱动桥」的唯一判据。**握手与 HTTP 面共用一份** —— 两处各写一份就会出现
 * 「网页直接拨号被挡、但同一个页面改走 fetch 就放行」这种半边收紧（2026-11-01 审计第 1 条）。
 *
 * WebSocket 握手不受 CORS 约束、HTTP 面又挡不住 DNS-rebinding，所以两处都得自己判：网页 scheme
 * 一律拒（`http(s)://` 只放行回环，供本机自研客户端与 DSH 控制页），扩展 scheme 与**不带 Origin**
 * 的本机客户端（扩展在部分版本不发送 Origin、curl/测试台也不发）放行。
 * @param origin - 请求的 `Origin` 头，缺失时为空串。
 * @returns 是否可信。
 */
function isTrustedRequestOrigin(origin: string): boolean {
  if (origin === '') return true
  if (/^(?:chrome|moz|ms|safari)-extension:\/\//.test(origin)) return true
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(origin)
}

/**
 * 只对**回环来源**回显 CORS：DSH 控制页（`http://127.0.0.1:<port>`）的设置分区要读
 * `/api/status` 做端口/扩展探测。其余来源（含任意公网网页）一律不回 ACAO。
 * @param origin - 请求的 `Origin` 头。
 * @returns 可回显的来源，或 undefined 表示不回。
 */
function loopbackCorsOrigin(origin: string): string | undefined {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(origin) ? origin : undefined
}

/**
 * 最小状态页（自刷新 + 清理按钮）。**不再把 token 内嵌进 HTML**（上游 v1.0.8 口径）：
 * 内嵌等于任何能 GET `/` 的本机程序都能读到唯一凭据，把 token 边界变成摆设。
 * @param port - 监听端口，只用于页脚展示。
 * @returns 完整 HTML 文本。
 */
function statusPageHtml(port: number): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DSH Browser Control — 状态</title>
<style>
  :root{--bg:#0f172a;--card:#1e293b;--border:#334155;--text:#e2e8f0;--dim:#94a3b8;
        --green:#22c55e;--green-bg:rgba(34,197,94,.12);--red:#ef4444;--red-bg:rgba(239,68,68,.10)}
  *{box-sizing:border-box;margin:0;padding:0}
  body{font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;background:var(--bg);
       color:var(--text);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:16px;max-width:440px;width:100%;overflow:hidden}
  .head{padding:20px 24px;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:12px}
  .dot{width:10px;height:10px;border-radius:50%;flex-shrink:0;background:var(--red)}
  .dot.on{background:var(--green);box-shadow:0 0 6px var(--green)}
  .head h1{font-size:15px;font-weight:600}.head small{color:var(--dim);font-size:11px}
  .rows{padding:16px 24px}
  .row{display:flex;justify-content:space-between;align-items:baseline;padding:7px 0;
       border-bottom:1px solid var(--border);font-size:13px}
  .row:last-child{border-bottom:none}
  .row .k{color:var(--dim)}.row .v{font-weight:500;text-align:right;max-width:260px;word-break:break-all}
  .badge{display:inline-block;padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:600}
  .badge.on{background:var(--green-bg);color:var(--green)}.badge.off{background:var(--red-bg);color:var(--red)}
  .actions{padding:8px 24px;display:flex;gap:8px}
  .btn{padding:7px 14px;border:1px solid var(--border);border-radius:9px;background:var(--card);
       color:var(--text);font-size:12px;cursor:pointer}.btn:hover{background:#334155}
  .btn.danger{border-color:var(--red);color:var(--red)}.btn.danger:hover{background:var(--red-bg)}
  .hint{color:var(--dim);font-size:11px;padding:4px 24px 8px}
  .tok{padding:0 24px 8px;display:flex;gap:8px;align-items:center}
  .tok input{flex:1;min-width:0;padding:6px 10px;border:1px solid var(--border);border-radius:9px;
       background:var(--bg);color:var(--text);font-size:12px}
  .pre{background:var(--bg);border-top:1px solid var(--border);padding:12px 24px}
  .pre code{color:var(--dim);font-size:11px;white-space:pre-wrap;word-break:break-all}
  .foot{text-align:center;padding:12px;font-size:11px;color:var(--dim)}
</style>
</head>
<body>
<div class="card">
  <div class="head">
    <div class="dot" id="dot"></div>
    <div><h1>DSH Browser Control</h1><small id="sub">加载中…</small></div>
  </div>
  <div class="rows" id="rows"></div>
  <div class="actions">
    <button class="btn" onclick="refresh()">刷新</button>
    <button class="btn danger" id="cleanup">🧹 清理截图 + 脚本草稿</button>
  </div>
  <div class="tok">
    <input id="token" type="password" autocomplete="off" placeholder="桥接 Token（仅本页会话内存，不写盘）">
  </div>
  <div class="hint">
    清理只删截图目录里 png/jpeg/webp/pdf/svg 这些产物，以及工作目录顶层的 __ 开头草稿脚本（其它文件不动）；<b>需要 Token</b>。
    Token 不在本页内嵌，关闭页面清空。
  </div>
  <div class="pre"><code id="raw"> </code></div>
  <div class="foot">DSH Browser Bridge · 127.0.0.1:${port}</div>
</div>
<script>
// 这些值里有一半是**扩展通过桥报上来的**（client / browser.name / version）——
// 直接拼进 innerHTML 就是让被控端能在状态页上执行脚本，而这页上正存着桥 token
// （输入框 + sessionStorage）。一律先转义再拼。
const esc=(s)=>String(s==null?'':s).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function refresh(){
  try{
    const r=await fetch('/api/status');const j=await r.json();
    const connected=j.extensionConnected;
    document.getElementById('dot').className='dot'+(connected?' on':'');
    document.getElementById('sub').textContent=connected
      ?(j.hello?j.hello.client+' '+j.hello.browser.name+' '+j.hello.browser.version:'已连接')
      :'等待浏览器扩展连接…';
    const rows=[
      ['监听端口','<span class="badge on">'+esc(j.port)+'</span>'],
      ['扩展状态',connected?'<span class="badge on">已连接</span>':'<span class="badge off">未连接</span>'],
      ['扩展类型',j.hello?esc(j.hello.client+' v'+j.hello.version):'—'],
      ['浏览器',j.hello?esc(j.hello.browser.name+' '+j.hello.browser.version):'—'],
      ['等待命令',esc(j.pendingCommands??0)],
      ['连接时间',j.connectedAt?esc(new Date(j.connectedAt).toLocaleString()):'—'],
      ['截图目录',esc(j.shotsDir||'—')],
      ['令牌强度',j.insecureToken?'<span class="badge off">默认/过短，建议改了</span>':'<span class="badge on">已自定义</span>'],
    ];
    document.getElementById('rows').innerHTML=rows.map(([k,v])=>'<div class="row"><span class="k">'+k+'</span><span class="v">'+v+'</span></div>').join('');
    document.getElementById('raw').textContent=JSON.stringify(j,null,2);
  }catch(e){document.getElementById('sub').textContent='连接失败: '+e.message}
}
function bridgeToken(){
  const el=document.getElementById('token');
  let t=(el.value||'').trim()||sessionStorage.getItem('dshBridgeToken')||'';
  if(!t){ t=(prompt('桥接 Token（在 profile 的 browser-bridge 配置里，token 字段）')||'').trim(); el.value=t; }
  if(t) sessionStorage.setItem('dshBridgeToken',t);
  return t;
}
document.getElementById('cleanup').onclick=async()=>{
  if(!confirm('确认清理截图与临时脚本？'))return;
  const r=await fetch('/api/cleanup',{method:'POST',headers:{'Authorization':'Bearer '+bridgeToken()}});
  const j=await r.json();
  if(r.status===401){alert('Token 不对，清理没有执行。');return;}
  alert(j.ok?('已删除 '+j.shotsRemoved+' 个截图，'+j.scratchRemoved.length+' 个草稿'):('失败：'+j.error));
  refresh();
};
refresh();setInterval(refresh,2000);
</script>
</body></html>`;
}
