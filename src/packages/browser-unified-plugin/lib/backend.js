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
import { classify } from 'browser-unified-core';
/** DESIGN §3.2 能力表：① extension。 */
export const EXTENSION_CAPABILITIES = Object.freeze({
    userProfile: true,
    desktopInput: true,
    screenshots: true,
    consoleLog: true,
    networkLog: true,
    extensionsDomain: false,
    disposable: false,
    needsExtension: true,
});
/** DESIGN §3.2 能力表：③ sandbox。 */
export const SANDBOX_CAPABILITIES = Object.freeze({
    userProfile: false,
    desktopInput: true,
    screenshots: true,
    consoleLog: true,
    networkLog: true,
    extensionsDomain: true,
    disposable: true,
    needsExtension: true,
});
/**
 * 扩展后端：包住 BridgeController.execute（不是 GuardedBridge），
 * 所以只读档 / 脚本开关、hold 同步、离线重试、classify、extension_offline 指名诊断都原样保留。
 */
export class ExtensionBackend {
    controller;
    forward;
    kind = 'extension';
    constructor(controller, 
    /** 真正往下发的那一份 execute（默认就是 controller.execute 本身）。 */
    forward = controller.execute.bind(controller)) {
        this.controller = controller;
        this.forward = forward;
    }
    get label() {
        try {
            const d = this.controller.describePolicy();
            const browser = d.browserName ?? d.pairing?.brandId;
            const profile = d.pairing?.profileName ?? d.pairing?.profileDir;
            return ['扩展', browser, profile].filter((s) => typeof s === 'string' && s.length > 0).join(' · ');
        }
        catch {
            return '扩展';
        }
    }
    capabilities() {
        return EXTENSION_CAPABILITIES;
    }
    status() {
        return this.controller.describePolicy();
    }
    async execute(command, params, options = {}) {
        // controller 需要 AbortSignal；缺省时给一个不会中止的信号（与 buddy 直连 controller 的做法一致）。
        const signal = options.signal ?? new AbortController().signal;
        // timeoutMs 只在显式给出时才传，和原来的调用方式完全一样。
        if (options.timeoutMs === undefined)
            return await this.forward(command, params, signal);
        return await this.forward(command, params, signal, options.timeoutMs);
    }
}
/**
 * sandbox 后端：包住现有 BrowserSandbox，不改它的进程、目录、端口逻辑。
 *
 * DESIGN 的 lifecycle.open 只带 mode，但现有 open 必须要 extensionDir，
 * 所以构造时拿到「怎么拼 open 参数」的函数，由适配器补进去。
 */
export class SandboxBackend {
    sandbox;
    openOptionsFor;
    kind = 'sandbox';
    constructor(sandbox, openOptionsFor) {
        this.sandbox = sandbox;
        this.openOptionsFor = openOptionsFor;
    }
    get label() {
        const id = this.sandbox.status().instanceId;
        return id === undefined ? 'sandbox' : 'sandbox · ' + id;
    }
    capabilities() {
        return SANDBOX_CAPABILITIES;
    }
    status() {
        return this.sandbox.status();
    }
    /** browser_sandbox 的 open：返回值原样透传（含 env: 'sandbox'）。 */
    async openWithStatus(mode) {
        return await this.sandbox.open(this.openOptionsFor(mode));
    }
    /** browser_sandbox 的 reset（= close + open）。 */
    async resetWithStatus(mode) {
        return await this.sandbox.reset(this.openOptionsFor(mode));
    }
    /** browser_sandbox 的 close。 */
    async closeWithStatus() {
        return await this.sandbox.close();
    }
    /** DESIGN §3.1 的 lifecycle 形状（返回 void）。browser_sandbox 用上面三个带状态的方法，保证回执字段不变。 */
    lifecycle = {
        open: async (options) => {
            await this.openWithStatus(options?.mode === 'headful' ? 'headful' : 'headless');
        },
        reset: async () => {
            await this.resetWithStatus(this.sandbox.status().mode === 'headful' ? 'headful' : 'headless');
        },
        close: async () => {
            await this.closeWithStatus();
        },
    };
    /**
     * 把命令送到沙箱自己的桥。**本步不接到工具面**：沙箱的桥没有挂 GuardedBridge / guardCommand，
     * 命令进去会绕过 URL 检查；路由要等 L3 定下沙箱用哪份策略。只供测试调用。
     */
    async execute(command, params, options = {}) {
        const bridge = this.sandbox.bridge;
        if (bridge === undefined) {
            throw classify(command, new Error('sandbox bridge is not open — run browser_sandbox with action "open" first'));
        }
        try {
            const opts = options.timeoutMs === undefined
                ? { signal: options.signal ?? new AbortController().signal }
                : { signal: options.signal ?? new AbortController().signal, timeoutMs: options.timeoutMs };
            return await bridge.execute(command, params, opts);
        }
        catch (error) {
            throw classify(command, error);
        }
    }
}
export function createBackendRegistry(extension, sandbox) {
    const sandboxOf = () => (typeof sandbox === 'function' ? sandbox() : sandbox);
    let current = extension;
    return {
        resolve(prefer) {
            if (prefer === undefined || prefer === 'extension') {
                current = extension;
                return extension;
            }
            if (prefer === 'sandbox') {
                throw new Error('browser backend "sandbox" 尚未接入命令路径：本步只把 sandbox 注册为后端，browser_* 命令仍走扩展后端。');
            }
            if (prefer === 'cdp-attached') {
                throw new Error('browser backend "cdp-attached" 未实现。');
            }
            throw new Error('unknown browser backend "' + String(prefer) + '"');
        },
        current() {
            return current;
        },
        list() {
            const sb = sandboxOf();
            return sb === undefined ? [extension] : [extension, sb];
        },
    };
}
/** 回执末尾那一行的前缀。 */
export const BACKEND_LINE_PREFIX = 'backend=';
function backendLine(kind) {
    return BACKEND_LINE_PREFIX + kind;
}
/** 在 render 结果的末尾追加一行 backend=<kind>（结构原样保留，只改最后一段文本）。 */
export function appendBackendLine(parts, kind) {
    const line = backendLine(kind);
    if (typeof parts === 'string')
        return parts + '\n' + line;
    if (Array.isArray(parts)) {
        const out = parts.slice();
        for (let i = out.length - 1; i >= 0; i -= 1) {
            const block = out[i];
            if (block !== null && typeof block === 'object' && typeof block.text === 'string') {
                out[i] = { ...block, text: block.text + '\n' + line };
                return out;
            }
        }
        out.push({ type: 'text', text: line });
        return out;
    }
    if (parts !== null && typeof parts === 'object' && typeof parts.text === 'string') {
        const block = parts;
        return { ...block, text: block.text + '\n' + line };
    }
    return parts;
}
/** 在错误 message 末尾追加一行 backend=<kind>。不改 code / effectState / 其它字段。 */
export function tagErrorBackend(error, kind) {
    if (!(error instanceof Error))
        return;
    const line = backendLine(kind);
    try {
        if (error.message === line || error.message.endsWith('\n' + line))
            return;
        error.message = error.message + '\n' + line;
    }
    catch {
        // message 不可写时保持原样：标注失败不能吞掉或替换原错误。
    }
}
/**
 * 给一个 browser_* 工具定义套上后端标注：
 *  - output.render（以及旧形状的顶层 render）结果末尾加一行 backend=<kind>；
 *  - execute 抛出的错误 message 末尾加一行 backend=<kind>。
 * 结构化返回值、schema、参数、描述都不动。
 */
export function tagToolBackend(definition, kind) {
    const source = definition;
    const wrapped = { ...source };
    const output = source.output;
    if (output !== undefined && output !== null && typeof output.render === 'function') {
        const render = output.render;
        wrapped.output = { ...output, render: (args, value) => appendBackendLine(render(args, value), kind) };
    }
    if (typeof source.render === 'function') {
        const render = source.render;
        wrapped.render = (args, value) => appendBackendLine(render(args, value), kind);
    }
    if (typeof source.execute === 'function') {
        const execute = source.execute;
        wrapped.execute = async (...args) => {
            try {
                return await execute(...args);
            }
            catch (error) {
                tagErrorBackend(error, kind);
                throw error;
            }
        };
    }
    return wrapped;
}
/** 这个工具名的回执该标哪个后端。非 browser_* 工具不标。 */
export function backendKindForTool(name) {
    if (typeof name !== 'string' || !name.startsWith('browser_'))
        return undefined;
    return name === 'browser_sandbox' ? 'sandbox' : 'extension';
}
/**
 * 在 ctx.tools.register 上统一包一层：index.ts（applyBrowserTools）、unified-tools.ts、buddy.ts
 * 三路注册都经过它，所以只在一处挂标注。返回还原函数。
 */
export function installBackendReceiptTags(ctx) {
    const tools = ctx.tools;
    const original = tools.register;
    const patched = function (definition) {
        const name = definition?.name;
        const kind = backendKindForTool(name);
        const tagged = kind === undefined || definition === null || typeof definition !== 'object'
            ? definition
            : tagToolBackend(definition, kind);
        return original.call(this, tagged);
    };
    tools.register = patched;
    return () => {
        if (tools.register === patched)
            tools.register = original;
    };
}
