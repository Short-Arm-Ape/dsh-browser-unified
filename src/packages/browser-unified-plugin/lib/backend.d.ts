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
import type { BrowserSandbox, SandboxMode, SandboxOpenOptions, SandboxStatus } from './sandbox.js';
export type BackendKind = 'extension' | 'cdp-attached' | 'sandbox';
/**
 * DESIGN §3.1 用了 BackendStatus 但没有定义字段。这里只装「现在已经有的读数」：
 * 扩展后端给 controller.describePolicy() 的快照，sandbox 给 SandboxStatus。
 */
export type BackendStatus = Readonly<Record<string, unknown>> | SandboxStatus;
export interface BrowserBackend {
    readonly kind: BackendKind;
    /** 给人/模型看的一句话：哪个浏览器、哪个资料页、哪个实例（沙箱带 instanceId）。 */
    readonly label: string;
    /** 静态能力表。策略层只用它决定「这条命令在这个后端上能不能问」，不猜品牌。 */
    capabilities(): BackendCapabilities;
    /** 活状态：连接、版本、协议、占用、错因。状态工具与 /api/status 都读它。 */
    status(): BackendStatus;
    /** 执行一条命令。策略已过完；这里只负责送到 + 如实回报失败（含 effectState）。 */
    execute(command: string, params: Record<string, unknown>, options: {
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<unknown>;
    /** 生命周期。只有沙箱实现；另外两个没有「开/关」这个概念。 */
    readonly lifecycle?: {
        open(options?: {
            mode?: 'headful' | 'headless';
        }): Promise<void>;
        reset(): Promise<void>;
        close(): Promise<void>;
    };
    /** X1：后端把「我身上发生了什么」推出来；去处由插件决定（§8）。 */
    readonly events?: AsyncIterable<BackendEvent>;
}
export interface BackendCapabilities {
    /** 用户已有登录态 —— 决定「这个结论能不能代表用户的浏览器」。 */
    readonly userProfile: boolean;
    /** 真实桌面输入（CDP Input.*）能不能落到页面。 */
    readonly desktopInput: boolean;
    readonly screenshots: boolean;
    readonly consoleLog: boolean;
    readonly networkLog: boolean;
    /** Extensions CDP 域（装卸/启用扩展）。 */
    readonly extensionsDomain: boolean;
    /** 弄坏即删：整个实例可以消失而不影响日常浏览器。 */
    readonly disposable: boolean;
    /** 运行前提：扩展必须在线。 */
    readonly needsExtension: boolean;
}
/** X1 事件。本步不实现事件流，只留类型占位。 */
export interface BackendEvent {
    readonly kind: string;
    readonly [key: string]: unknown;
}
/** DESIGN §3.2 能力表：① extension。 */
export declare const EXTENSION_CAPABILITIES: BackendCapabilities;
/** DESIGN §3.2 能力表：③ sandbox。 */
export declare const SANDBOX_CAPABILITIES: BackendCapabilities;
/** 扩展后端需要的 controller 最小面（BridgeController 满足它）。 */
export interface ExtensionControllerLike {
    execute(command: string, params: Record<string, unknown>, signal: AbortSignal, timeoutMs?: number): Promise<unknown>;
    describePolicy(): Record<string, unknown> & {
        browserName?: string;
        pairing?: {
            brandId: string;
            profileDir: string;
            profileName?: string;
        };
    };
}
/**
 * 扩展后端：包住 BridgeController.execute（不是 GuardedBridge），
 * 所以只读档 / 脚本开关、hold 同步、离线重试、classify、extension_offline 指名诊断都原样保留。
 */
export declare class ExtensionBackend implements BrowserBackend {
    private readonly controller;
    private readonly forward;
    readonly kind: "extension";
    constructor(controller: ExtensionControllerLike, 
    /** 真正往下发的那一份 execute（默认就是 controller.execute 本身）。 */
    forward?: ExtensionControllerLike['execute']);
    get label(): string;
    capabilities(): BackendCapabilities;
    status(): BackendStatus;
    execute(command: string, params: Record<string, unknown>, options?: {
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<unknown>;
}
/**
 * sandbox 后端：包住现有 BrowserSandbox，不改它的进程、目录、端口逻辑。
 *
 * DESIGN 的 lifecycle.open 只带 mode，但现有 open 必须要 extensionDir，
 * 所以构造时拿到「怎么拼 open 参数」的函数，由适配器补进去。
 */
export declare class SandboxBackend implements BrowserBackend {
    readonly sandbox: BrowserSandbox;
    private readonly openOptionsFor;
    readonly kind: "sandbox";
    constructor(sandbox: BrowserSandbox, openOptionsFor: (mode: SandboxMode) => SandboxOpenOptions);
    get label(): string;
    capabilities(): BackendCapabilities;
    status(): SandboxStatus;
    /** browser_sandbox 的 open：返回值原样透传（含 env: 'sandbox'）。 */
    openWithStatus(mode: SandboxMode): Promise<SandboxStatus>;
    /** browser_sandbox 的 reset（= close + open）。 */
    resetWithStatus(mode: SandboxMode): Promise<SandboxStatus>;
    /** browser_sandbox 的 close。 */
    closeWithStatus(): Promise<SandboxStatus>;
    /** DESIGN §3.1 的 lifecycle 形状（返回 void）。browser_sandbox 用上面三个带状态的方法，保证回执字段不变。 */
    readonly lifecycle: {
        open: (options?: {
            mode?: "headful" | "headless";
        }) => Promise<void>;
        reset: () => Promise<void>;
        close: () => Promise<void>;
    };
    /**
     * 把命令送到沙箱自己的桥。**本步不接到工具面**：沙箱的桥没有挂 GuardedBridge / guardCommand，
     * 命令进去会绕过 URL 检查；路由要等 L3 定下沙箱用哪份策略。只供测试调用。
     */
    execute(command: string, params: Record<string, unknown>, options?: {
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<unknown>;
}
export interface BackendRegistry {
    /** 不传或传 'extension' → 扩展后端；'sandbox' / 'cdp-attached' → 抛错（本步未接入命令路径 / 未实现）。 */
    resolve(prefer?: BackendKind | string): BrowserBackend;
    /** 最近一次 resolve 选中的后端。本步恒为 extension。 */
    current(): BrowserBackend;
    /** 已注册的后端，顺序固定：extension、sandbox。 */
    list(): readonly BrowserBackend[];
}
export declare function createBackendRegistry(extension: BrowserBackend, sandbox?: BrowserBackend | (() => BrowserBackend | undefined)): BackendRegistry;
/** 回执末尾那一行的前缀。 */
export declare const BACKEND_LINE_PREFIX = "backend=";
/** 在 render 结果的末尾追加一行 backend=<kind>（结构原样保留，只改最后一段文本）。 */
export declare function appendBackendLine(parts: unknown, kind: BackendKind): unknown;
/** 在错误 message 末尾追加一行 backend=<kind>。不改 code / effectState / 其它字段。 */
export declare function tagErrorBackend(error: unknown, kind: BackendKind): void;
/**
 * 给一个 browser_* 工具定义套上后端标注：
 *  - output.render（以及旧形状的顶层 render）结果末尾加一行 backend=<kind>；
 *  - execute 抛出的错误 message 末尾加一行 backend=<kind>。
 * 结构化返回值、schema、参数、描述都不动。
 */
export declare function tagToolBackend<T extends object>(definition: T, kind: BackendKind): T;
/** 这个工具名的回执该标哪个后端。非 browser_* 工具不标。 */
export declare function backendKindForTool(name: unknown): BackendKind | undefined;
/**
 * 在 ctx.tools.register 上统一包一层：index.ts（applyBrowserTools）、unified-tools.ts、buddy.ts
 * 三路注册都经过它，所以只在一处挂标注。返回还原函数。
 */
export declare function installBackendReceiptTags(ctx: {
    tools: {
        register: (definition: unknown) => unknown;
    };
}): () => void;
