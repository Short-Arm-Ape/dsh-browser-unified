/**
 * browser_sandbox 雏形（DESIGN §7 / v0.12 L2）。
 * 给模型一个可弃的临时浏览器：独立 userDataDir / 端口 / shotsDir / token。
 * 弄炸不影响日常浏览器。回执一律带 env: sandbox。
 * @module browser-unified-plugin/sandbox
 */
import { BridgeServer } from 'browser-unified-core';
export type SandboxMode = 'headful' | 'headless';
export interface SandboxStatus {
    readonly env: 'sandbox';
    readonly open: boolean;
    readonly instanceId?: string;
    readonly mode?: SandboxMode;
    readonly port?: number;
    readonly userDataDir?: string;
    readonly shotsDir?: string;
    readonly extensionConnected?: boolean;
    readonly pid?: number;
    readonly note?: string;
}
export interface SandboxOpenOptions {
    readonly mode?: SandboxMode;
    readonly extensionDir: string;
    readonly browserExe?: string;
    readonly log?: (line: string) => void;
    /** 覆盖默认令牌；默认与扩展 DEFAULT_TOKEN（dsh-local）一致，否则 hello 永远到不了。 */
    readonly token?: string;
}
/** 本扩展的 id（由 manifest.json 里的 key 决定，固定为 fjfadpikcheabddiadpjjkpcgmpiohdf）。 */
export declare const SANDBOX_EXTENSION_ID = "fjfadpikcheabddiadpjjkpcgmpiohdf";
export interface ResolveEnv {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly exists?: (p: string) => boolean;
}
/**
 * Windows 上 Edge / Chrome 的默认安装位置。
 * Edge 在前：Windows 侧验收用的是 Edge，且 Win10/11 自带 Edge。
 */
export declare function windowsBrowserCandidates(env?: NodeJS.ProcessEnv): string[];
/**
 * 找 sandbox 要拉起的浏览器。
 * - 显式配置（autoLaunchBrowserExe）存在时优先。
 * - Windows：按默认安装位置找 Edge，再找 Chrome；都没有就报错（以前会落到裸名 google-chrome，spawn 异步 ENOENT）。
 * - 其它平台：保持原有顺序（/usr/bin/google-chrome 等）。
 */
export declare function resolveChrome(explicit?: string, options?: ResolveEnv): string;
/**
 * 没配 autoLaunchExtensionDir 时，按插件自身位置和 cwd 找未打包扩展目录。
 * here 是 lib/（或 src/）所在目录：
 * - 源码树：here/../../../extension = src/extension
 * - 装进 DSH 的包：here/../extension = <pkg>/extension（打包时由 build-pack 从 src/extension 拷入）
 */
export declare function sandboxExtensionDirCandidates(here: string, cwd?: string): string[];
/**
 * 从浏览器 profile 的 Preferences / Secure Preferences 里找已加载的本扩展的安装路径
 * （用户用「加载已解压的扩展程序」装的那份）。只接受磁盘上确实有 manifest.json 的目录。
 */
export declare function extensionDirFromBrowserProfiles(): string | undefined;
/**
 * 默认扩展目录解析（显式 autoLaunchExtensionDir 由调用方先判断并优先）。
 * 顺序：插件位置 / cwd 附近的候选 → 浏览器 profile 里记录的已加载扩展路径。
 */
export declare function findDefaultSandboxExtensionDir(here: string, cwd?: string): string | undefined;
export interface ProcRow {
    readonly pid: number;
    readonly ppid: number;
    readonly cmd: string;
}
/**
 * 找出属于这个 sandbox 的浏览器进程：命令行里带本次的临时根目录（dsh-sandbox-XXXX，
 * userDataDir / 扩展副本都在它下面）。Edge 的启动器进程先退出后，真正的主进程
 * 命令行里仍带着 --user-data-dir=<root>/profile，所以按目录找，不依赖启动器 pid。
 * 再把这些进程的子孙一并算上。
 */
export declare function findSandboxPids(rootDir: string, options?: {
    platform?: NodeJS.Platform;
    rows?: readonly ProcRow[];
}): number[];
export declare class BrowserSandbox {
    private instanceId;
    private rootDir;
    private server;
    private child;
    private mode;
    private port;
    private token;
    private userDataDir;
    private shotsDir;
    private extensionDir;
    private log;
    status(): SandboxStatus;
    open(options: SandboxOpenOptions): Promise<SandboxStatus>;
    close(): Promise<SandboxStatus>;
    reset(options: SandboxOpenOptions): Promise<SandboxStatus>;
    get bridge(): BridgeServer | undefined;
}
