/**
 * 浏览器后端 seam（DESIGN §3）：BrowserBackend 接口、扩展 / sandbox 两个适配器、注册点。
 *
 * 2026-12-18 第 2 步落地（小方案：后端接口落地小方案-2026-12-18）。本步的边界：
 *  - 默认 resolve() 永远返回扩展后端；扩展离线也不自动改走 sandbox（§3.3「②③ 不参与自动降级」）。
 *  - 显式要 sandbox / cdp-attached 时抛错，不悄悄换回 extension。本步没有任何配置键或工具参数能指定后端。
 *  - sandbox 只作为后端注册，browser_sandbox 的 open / reset / close / status 经它调用；
 *    它的 execute 已实现，但**不接到工具面**（沙箱的桥没有挂策略，命令路由要等 L3）。
 *  - 不实现 events（X1）、不实现 cdp-attached。
 *
 * @module browser-unified-plugin/backend
 */

import { classify } from 'browser-unified-core'
import type { BrowserSandbox, SandboxMode, SandboxOpenOptions, SandboxStatus } from './sandbox.js'

export type BackendKind = 'extension' | 'cdp-attached' | 'sandbox'

/**
 * DESIGN §3.1 用了 BackendStatus 但没有定义字段。这里只装「现在已经有的读数」：
 * 扩展后端给 controller.describePolicy() 的快照，sandbox 给 SandboxStatus。
 */
export type BackendStatus = Readonly<Record<string, unknown>> | SandboxStatus

export interface BrowserBackend {
  readonly kind: BackendKind
  /** 给人/模型看的一句话：哪个浏览器、哪个资料页、哪个实例（沙箱带 instanceId）。 */
  readonly label: string
  /** 静态能力表。策略层只用它决定「这条命令在这个后端上能不能问」，不猜品牌。 */
  capabilities(): BackendCapabilities
  /** 活状态：连接、版本、协议、占用、错因。状态工具与 /api/status 都读它。 */
  status(): BackendStatus
  /** 执行一条命令。策略已过完；这里只负责送到 + 如实回报失败（含 effectState）。 */
  execute(command: string, params: Record<string, unknown>, options: {
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<unknown>
  /** 生命周期。只有沙箱实现；另外两个没有「开/关」这个概念。 */
  readonly lifecycle?: {
    open(options?: { mode?: 'headful' | 'headless' }): Promise<void>
    reset(): Promise<void>
    close(): Promise<void>
  }
  /** X1：后端把「我身上发生了什么」推出来；去处由插件决定（§8）。 */
  readonly events?: AsyncIterable<BackendEvent>
}

export interface BackendCapabilities {
  /** 用户已有登录态 —— 决定「这个结论能不能代表用户的浏览器」。 */
  readonly userProfile: boolean
  /** 真实桌面输入（CDP Input.*）能不能落到页面。 */
  readonly desktopInput: boolean
  readonly screenshots: boolean
  readonly consoleLog: boolean
  readonly networkLog: boolean
  /** Extensions CDP 域（装卸/启用扩展）。 */
  readonly extensionsDomain: boolean
  /** 弄坏即删：整个实例可以消失而不影响日常浏览器。 */
  readonly disposable: boolean
  /** 运行前提：扩展必须在线。 */
  readonly needsExtension: boolean
}

/** X1 事件。本步不实现事件流，只留类型占位。 */
export interface BackendEvent {
  readonly kind: string
  readonly [key: string]: unknown
}

/** DESIGN §3.2 能力表：① extension。 */
export const EXTENSION_CAPABILITIES: BackendCapabilities = Object.freeze({
  userProfile: true,
  desktopInput: true,
  screenshots: true,
  consoleLog: true,
  networkLog: true,
  extensionsDomain: false,
  disposable: false,
  needsExtension: true,
})

/** DESIGN §3.2 能力表：③ sandbox。 */
export const SANDBOX_CAPABILITIES: BackendCapabilities = Object.freeze({
  userProfile: false,
  desktopInput: true,
  screenshots: true,
  consoleLog: true,
  networkLog: true,
  extensionsDomain: true,
  disposable: true,
  needsExtension: true,
})

/** 扩展后端需要的 controller 最小面（BridgeController 满足它）。 */
export interface ExtensionControllerLike {
  execute(command: string, params: Record<string, unknown>, signal: AbortSignal, timeoutMs?: number): Promise<unknown>
  describePolicy(): Record<string, unknown> & {
    browserName?: string
    pairing?: {
      brandId: string
      profileDir: string
      profileName?: string
    }
  }
}

/**
 * 扩展后端：包住 BridgeController.execute（不是 GuardedBridge），
 * 所以只读档 / 脚本开关、hold 同步、离线重试、classify、extension_offline 指名诊断都原样保留。
 */
export class ExtensionBackend implements BrowserBackend {
  private readonly controller: ExtensionControllerLike
  private readonly forward: ExtensionControllerLike['execute']
  readonly kind = 'extension' as const

  constructor(controller: ExtensionControllerLike,
    /** 真正往下发的那一份 execute（默认就是 controller.execute 本身）。 */
    forward: ExtensionControllerLike['execute'] = controller.execute.bind(controller)) {
    this.controller = controller
    this.forward = forward
  }

  get label(): string {
    try {
      const d = this.controller.describePolicy()
      const browser = d.browserName ?? d.pairing?.brandId
      const profile = d.pairing?.profileName ?? d.pairing?.profileDir
      return ['扩展', browser, profile].filter((s) => typeof s === 'string' && s.length > 0).join(' · ')
    } catch {
      return '扩展'
    }
  }

  capabilities(): BackendCapabilities {
    return EXTENSION_CAPABILITIES
  }

  status(): BackendStatus {
    return this.controller.describePolicy()
  }

  async execute(command: string, params: Record<string, unknown>, options: {
    timeoutMs?: number
    signal?: AbortSignal
  } = {}): Promise<unknown> {
    // controller 需要 AbortSignal；缺省时给一个不会中止的信号（与 buddy 直连 controller 的做法一致）。
    const signal = options.signal ?? new AbortController().signal
    // timeoutMs 只在显式给出时才传，和原来的调用方式完全一样。
    if (options.timeoutMs === undefined) return await this.forward(command, params, signal)
    return await this.forward(command, params, signal, options.timeoutMs)
  }
}

/**
 * sandbox 后端：包住现有 BrowserSandbox，不改它的进程、目录、端口逻辑。
 *
 * DESIGN 的 lifecycle.open 只带 mode，但现有 open 必须要 extensionDir，
 * 所以构造时拿到「怎么拼 open 参数」的函数，由适配器补进去。
 */
export class SandboxBackend implements BrowserBackend {
  readonly sandbox: BrowserSandbox
  private readonly openOptionsFor: (mode: SandboxMode) => SandboxOpenOptions
  readonly kind = 'sandbox' as const

  constructor(sandbox: BrowserSandbox, openOptionsFor: (mode: SandboxMode) => SandboxOpenOptions) {
    this.sandbox = sandbox
    this.openOptionsFor = openOptionsFor
  }

  get label(): string {
    const id = this.sandbox.status().instanceId
    return id === undefined ? 'sandbox' : 'sandbox · ' + id
  }

  capabilities(): BackendCapabilities {
    return SANDBOX_CAPABILITIES
  }

  status(): SandboxStatus {
    return this.sandbox.status()
  }

  /** browser_sandbox 的 open：返回值原样透传（含 env: 'sandbox'）。 */
  async openWithStatus(mode: SandboxMode): Promise<SandboxStatus> {
    return await this.sandbox.open(this.openOptionsFor(mode))
  }

  /** browser_sandbox 的 reset（= close + open）。 */
  async resetWithStatus(mode: SandboxMode): Promise<SandboxStatus> {
    return await this.sandbox.reset(this.openOptionsFor(mode))
  }

  /** browser_sandbox 的 close。 */
  async closeWithStatus(): Promise<SandboxStatus> {
    return await this.sandbox.close()
  }

  /** DESIGN §3.1 的 lifecycle 形状（返回 void）。browser_sandbox 用上面三个带状态的方法，保证回执字段不变。 */
  readonly lifecycle = {
    open: async (options?: { mode?: 'headful' | 'headless' }): Promise<void> => {
      await this.openWithStatus(options?.mode === 'headful' ? 'headful' : 'headless')
    },
    reset: async (): Promise<void> => {
      await this.resetWithStatus(this.sandbox.status().mode === 'headful' ? 'headful' : 'headless')
    },
    close: async (): Promise<void> => {
      await this.closeWithStatus()
    },
  }

  /**
   * 把命令送到沙箱自己的桥。**本步不接到工具面**：沙箱的桥没有挂 GuardedBridge / guardCommand，
   * 命令进去会绕过 URL 检查；路由要等 L3 定下沙箱用哪份策略。只供测试调用。
   */
  async execute(command: string, params: Record<string, unknown>, options: {
    timeoutMs?: number
    signal?: AbortSignal
  } = {}): Promise<unknown> {
    const bridge = this.sandbox.bridge
    if (bridge === undefined) {
      throw classify(command, new Error('sandbox bridge is not open — run browser_sandbox with action "open" first'))
    }
    try {
      const opts = options.timeoutMs === undefined
        ? { signal: options.signal ?? new AbortController().signal }
        : { signal: options.signal ?? new AbortController().signal, timeoutMs: options.timeoutMs }
      return await bridge.execute(command, params, opts)
    } catch (error) {
      throw classify(command, error)
    }
  }
}

export interface BackendRegistry {
  /** 不传或传 'extension' → 扩展后端；'sandbox' / 'cdp-attached' → 抛错（本步未接入命令路径 / 未实现）。 */
  resolve(prefer?: BackendKind | string): BrowserBackend
  /** 最近一次 resolve 选中的后端。本步恒为 extension。 */
  current(): BrowserBackend
  /** 已注册的后端，顺序固定：extension、sandbox。 */
  list(): readonly BrowserBackend[]
}

export function createBackendRegistry(extension: BrowserBackend, sandbox?: BrowserBackend | (() => BrowserBackend | undefined)): BackendRegistry {
  const sandboxOf = () => (typeof sandbox === 'function' ? sandbox() : sandbox)
  let current: BrowserBackend = extension
  return {
    resolve(prefer?: BackendKind | string): BrowserBackend {
      if (prefer === undefined || prefer === 'extension') {
        current = extension
        return extension
      }
      if (prefer === 'sandbox') {
        throw new Error('browser backend "sandbox" 尚未接入命令路径：本步只把 sandbox 注册为后端，browser_* 命令仍走扩展后端。')
      }
      if (prefer === 'cdp-attached') {
        throw new Error('browser backend "cdp-attached" 未实现。')
      }
      throw new Error('unknown browser backend "' + String(prefer) + '"')
    },
    current(): BrowserBackend {
      return current
    },
    list(): readonly BrowserBackend[] {
      const sb = sandboxOf()
      return sb === undefined ? [extension] : [extension, sb]
    },
  }
}

/** 回执末尾那一行的前缀。 */
export const BACKEND_LINE_PREFIX = 'backend='
function backendLine(kind: BackendKind): string {
  return BACKEND_LINE_PREFIX + kind
}

/** 在 render 结果的末尾追加一行 backend=<kind>（结构原样保留，只改最后一段文本）。 */
export function appendBackendLine(parts: unknown, kind: BackendKind): unknown {
  const line = backendLine(kind)
  if (typeof parts === 'string') return parts + '\n' + line
  if (Array.isArray(parts)) {
    const out = parts.slice()
    for (let i = out.length - 1; i >= 0; i -= 1) {
      const block = out[i]
      if (block !== null && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string') {
        out[i] = { ...(block as object), text: (block as { text: string }).text + '\n' + line }
        return out
      }
    }
    out.push({ type: 'text', text: line })
    return out
  }
  if (parts !== null && typeof parts === 'object' && typeof (parts as { text?: unknown }).text === 'string') {
    const block = parts as { text: string }
    return { ...block, text: block.text + '\n' + line }
  }
  return parts
}

/** 在错误 message 末尾追加一行 backend=<kind>。不改 code / effectState / 其它字段。 */
export function tagErrorBackend(error: unknown, kind: BackendKind): void {
  if (!(error instanceof Error)) return
  const line = backendLine(kind)
  try {
    if (error.message === line || error.message.endsWith('\n' + line)) return
    error.message = error.message + '\n' + line
  } catch {
    // message 不可写时保持原样：标注失败不能吞掉或替换原错误。
  }
}

/**
 * 给一个 browser_* 工具定义套上后端标注：
 *  - output.render（以及旧形状的顶层 render）结果末尾加一行 backend=<kind>；
 *  - execute 抛出的错误 message 末尾加一行 backend=<kind>。
 * 结构化返回值、schema、参数、描述都不动。
 */
export function tagToolBackend<T extends object>(definition: T, kind: BackendKind): T {
  const source = definition as any
  const wrapped: any = { ...source }
  const output = source.output
  if (output !== undefined && output !== null && typeof output.render === 'function') {
    const render = output.render
    wrapped.output = { ...output, render: (args: unknown, value: unknown) => appendBackendLine(render(args, value), kind) }
  }
  if (typeof source.render === 'function') {
    const render = source.render
    wrapped.render = (args: unknown, value: unknown) => appendBackendLine(render(args, value), kind)
  }
  if (typeof source.execute === 'function') {
    const execute = source.execute
    wrapped.execute = async (...args: unknown[]) => {
      try {
        return await execute(...args)
      } catch (error) {
        tagErrorBackend(error, kind)
        throw error
      }
    }
  }
  return wrapped as T
}

/** 这个工具名的回执该标哪个后端。非 browser_* 工具不标。 */
export function backendKindForTool(name: unknown): BackendKind | undefined {
  if (typeof name !== 'string' || !name.startsWith('browser_')) return undefined
  return name === 'browser_sandbox' ? 'sandbox' : 'extension'
}

/**
 * 在 ctx.tools.register 上统一包一层：index.ts（applyBrowserTools）、unified-tools.ts、buddy.ts
 * 三路注册都经过它，所以只在一处挂标注。返回还原函数。
 */
export function installBackendReceiptTags(ctx: {
  tools: {
    register: (definition: unknown) => unknown
  }
}): () => void {
  const tools = ctx.tools
  const original = tools.register
  const patched = function (this: unknown, definition: any) {
    const name = definition?.name
    const kind = backendKindForTool(name)
    const tagged = kind === undefined || definition === null || typeof definition !== 'object'
      ? definition
      : tagToolBackend(definition, kind)
    return original.call(this, tagged)
  }
  tools.register = patched
  return () => {
    if (tools.register === patched) tools.register = original
  }
}
