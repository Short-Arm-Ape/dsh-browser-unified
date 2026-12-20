/**
 * browser_sandbox 雏形（DESIGN §7 / v0.12 L2）。
 * 给模型一个可弃的临时浏览器：独立 userDataDir / 端口 / shotsDir / token。
 * 弄炸不影响日常浏览器。回执一律带 env: sandbox。
 * @module browser-unified-plugin/sandbox
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, mkdirSync, cpSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { BridgeServer } from 'browser-unified-core';
import { hostStyle, locateExtensionProfile, toLinuxPath } from './browser-profiles.js';
const EXT_SCAN_BASE = 9777;
const EXT_SCAN_COUNT = 10;
const DEFAULT_SANDBOX_TOKEN = 'dsh-local';
function portFree(port) {
    return new Promise((resolve) => {
        const server = createServer();
        server.once('error', () => resolve(false));
        server.listen(port, '127.0.0.1', () => {
            server.close(() => resolve(true));
        });
    });
}
async function freePortInExtensionScanRange() {
    // 扩展只扫 9777..9786；沙箱桥必须落在这个窗口，否则 --load-extension 后永远连不上。
    for (let i = 0; i < EXT_SCAN_COUNT; i += 1) {
        const port = EXT_SCAN_BASE + i;
        if (await portFree(port))
            return port;
    }
    throw new Error('9777-9786 都被占着，沙箱桥没端口可用（先关掉多余的 dsh 桥）');
}
async function freeDebugPort() {
    return await new Promise((resolve, reject) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (addr === null || typeof addr === 'string') {
                server.close();
                reject(new Error('could not allocate debug port'));
                return;
            }
            const port = addr.port;
            server.close((err) => (err ? reject(err) : resolve(port)));
        });
        server.on('error', reject);
    });
}
/** 本扩展的 id（由 manifest.json 里的 key 决定，固定为 fjfadpikcheabddiadpjjkpcgmpiohdf）。 */
export const SANDBOX_EXTENSION_ID = 'fjfadpikcheabddiadpjjkpcgmpiohdf';
/**
 * Windows 上 Edge / Chrome 的默认安装位置。
 * Edge 在前：Windows 侧验收用的是 Edge，且 Win10/11 自带 Edge。
 */
export function windowsBrowserCandidates(env = process.env) {
    const roots = [
        env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'],
        env['ProgramFiles'] ?? env['PROGRAMFILES'],
        env['ProgramW6432'] ?? env['PROGRAMW6432'],
        env['LOCALAPPDATA'],
    ].filter((v) => typeof v === 'string' && v.trim() !== '');
    const useRoots = roots.length > 0 ? roots : ['C:\\Program Files (x86)', 'C:\\Program Files'];
    const rels = [
        ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
        ['Google', 'Chrome', 'Application', 'chrome.exe'],
    ];
    const out = [];
    for (const rel of rels) {
        for (const root of useRoots) {
            const base = root.replace(/[\\/]+$/, '');
            const c = [base, ...rel].join('\\');
            if (!out.some((x) => x.toLowerCase() === c.toLowerCase()))
                out.push(c);
        }
    }
    return out;
}
/**
 * 找 sandbox 要拉起的浏览器。
 * - 显式配置（autoLaunchBrowserExe）存在时优先。
 * - Windows：按默认安装位置找 Edge，再找 Chrome；都没有就报错（以前会落到裸名 google-chrome，spawn 异步 ENOENT）。
 * - 其它平台：保持原有顺序（/usr/bin/google-chrome 等）。
 */
export function resolveChrome(explicit, options = {}) {
    const exists = options.exists ?? existsSync;
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    if (explicit && exists(explicit))
        return explicit;
    if (platform === 'win32') {
        for (const c of windowsBrowserCandidates(env)) {
            if (exists(c))
                return c;
        }
        throw new Error('找不到 Edge/Chrome 可执行文件（Windows 默认安装位置里没有 msedge.exe / chrome.exe）。请在设置里填 autoLaunchBrowserExe。');
    }
    const candidates = [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium',
        'google-chrome',
        'chromium',
    ];
    for (const c of candidates) {
        if (c.includes('/') && exists(c))
            return c;
        if (!c.includes('/'))
            return c;
    }
    throw new Error('找不到 Chrome/Chromium 可执行文件');
}
function isExtensionDir(dir) {
    try {
        return existsSync(path.join(dir, 'manifest.json'));
    }
    catch {
        return false;
    }
}
/**
 * 没配 autoLaunchExtensionDir 时，按插件自身位置和 cwd 找未打包扩展目录。
 * here 是 lib/（或 src/）所在目录：
 * - 源码树：here/../../../extension = src/extension
 * - 装进 DSH 的包：here/../extension = <pkg>/extension（打包时由 build-pack 从 src/extension 拷入）
 */
export function sandboxExtensionDirCandidates(here, cwd = process.cwd()) {
    return [...new Set([
            path.resolve(here, '..', '..', '..', 'extension'),
            path.resolve(here, '..', 'extension'),
            path.resolve(cwd, 'extension'),
            path.resolve(cwd, 'src', 'extension'),
        ])];
}
/**
 * 从浏览器 profile 的 Preferences / Secure Preferences 里找已加载的本扩展的安装路径
 * （用户用「加载已解压的扩展程序」装的那份）。只接受磁盘上确实有 manifest.json 的目录。
 */
export function extensionDirFromBrowserProfiles() {
    try {
        const found = locateExtensionProfile({ extensionId: SANDBOX_EXTENSION_ID });
        const loc = found.location;
        const raw = loc?.extensionPath;
        if (loc === undefined || raw === undefined || raw === '')
            return undefined;
        let p = raw;
        const isWinAbs = /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\');
        if (hostStyle() === 'wsl' && isWinAbs)
            p = toLinuxPath(p);
        if (!path.isAbsolute(p) && !isWinAbs) {
            // 商店/打包安装的扩展：路径相对 <profile>/Extensions。
            p = path.join(loc.userDataDirLocal, loc.profileDir, 'Extensions', p);
        }
        return isExtensionDir(p) ? p : undefined;
    }
    catch {
        return undefined;
    }
}
/**
 * 默认扩展目录解析（显式 autoLaunchExtensionDir 由调用方先判断并优先）。
 * 顺序：插件位置 / cwd 附近的候选 → 浏览器 profile 里记录的已加载扩展路径。
 */
export function findDefaultSandboxExtensionDir(here, cwd = process.cwd()) {
    for (const c of sandboxExtensionDirCandidates(here, cwd)) {
        if (isExtensionDir(c))
            return c;
    }
    return extensionDirFromBrowserProfiles();
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function normForMatch(s, windows) {
    const t = s.replace(/\\/g, '/');
    return windows ? t.toLowerCase() : t;
}
/** 列出当前进程表（pid / ppid / 命令行）。读不到时返回空数组。 */
function listProcesses(windows) {
    const rows = [];
    if (windows) {
        try {
            const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 15_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
            if (r.status !== 0 || !r.stdout)
                return rows;
            const parsed = JSON.parse(r.stdout);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const item of list) {
                const o = (item ?? {});
                const pid = Number(o['ProcessId']);
                if (!Number.isInteger(pid) || pid <= 0)
                    continue;
                rows.push({ pid, ppid: Number(o['ParentProcessId']) || 0, cmd: typeof o['CommandLine'] === 'string' ? o['CommandLine'] : '' });
            }
        }
        catch { /* ignore */ }
        return rows;
    }
    let names = [];
    try {
        names = readdirSync('/proc');
    }
    catch {
        return rows;
    }
    for (const n of names) {
        if (!/^\d+$/.test(n))
            continue;
        const pid = Number(n);
        try {
            const cmd = readFileSync('/proc/' + n + '/cmdline', 'utf8').replace(/\0/g, ' ');
            let ppid = 0;
            try {
                const stat = readFileSync('/proc/' + n + '/stat', 'utf8');
                const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                ppid = Number(after[1]) || 0;
            }
            catch { /* ignore */ }
            rows.push({ pid, ppid, cmd });
        }
        catch { /* 进程已退出或无权读 */ }
    }
    return rows;
}
/**
 * 找出属于这个 sandbox 的浏览器进程：命令行里带本次的临时根目录（dsh-sandbox-XXXX，
 * userDataDir / 扩展副本都在它下面）。Edge 的启动器进程先退出后，真正的主进程
 * 命令行里仍带着 --user-data-dir=<root>/profile，所以按目录找，不依赖启动器 pid。
 * 再把这些进程的子孙一并算上。
 */
export function findSandboxPids(rootDir, options = {}) {
    const windows = (options.platform ?? process.platform) === 'win32';
    const rows = options.rows ?? listProcesses(windows);
    const needle = normForMatch(rootDir, windows);
    const self = process.pid;
    const hit = new Set();
    for (const r of rows) {
        if (r.pid === self)
            continue;
        if (r.cmd && normForMatch(r.cmd, windows).includes(needle))
            hit.add(r.pid);
    }
    let grew = true;
    while (grew) {
        grew = false;
        for (const r of rows) {
            if (r.pid !== self && !hit.has(r.pid) && hit.has(r.ppid)) {
                hit.add(r.pid);
                grew = true;
            }
        }
    }
    return [...hit];
}
function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (e) {
        return e.code === 'EPERM';
    }
}
function killPid(pid, windows, force) {
    if (windows) {
        try {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
        }
        catch { /* ignore */ }
        return;
    }
    try {
        process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
    }
    catch { /* ignore */ }
}
export class BrowserSandbox {
    instanceId;
    rootDir;
    server;
    child;
    mode = 'headless';
    port;
    token;
    userDataDir;
    shotsDir;
    extensionDir;
    log;
    status() {
        if (this.instanceId === undefined) {
            return { env: 'sandbox', open: false, note: 'sandbox closed' };
        }
        return {
            env: 'sandbox',
            open: true,
            instanceId: this.instanceId,
            mode: this.mode,
            port: this.port,
            userDataDir: this.userDataDir,
            shotsDir: this.shotsDir,
            extensionConnected: this.server?.status.extensionConnected === true,
            pid: this.child?.pid,
        };
    }
    async open(options) {
        if (this.instanceId !== undefined) {
            return { ...this.status(), note: 'already open' };
        }
        if (!options.extensionDir || !existsSync(options.extensionDir)) {
            throw new Error('browser_sandbox open 需要存在的 extensionDir（未打包扩展目录）');
        }
        this.log = options.log;
        this.mode = options.mode === 'headful' ? 'headful' : 'headless';
        this.instanceId = randomUUID();
        this.rootDir = mkdtempSync(path.join(tmpdir(), 'dsh-sandbox-'));
        this.userDataDir = path.join(this.rootDir, 'profile');
        this.shotsDir = path.join(this.rootDir, 'shots');
        const downloads = path.join(this.rootDir, 'downloads');
        const extCopy = path.join(this.rootDir, 'extension');
        mkdirSync(this.userDataDir, { recursive: true });
        mkdirSync(this.shotsDir, { recursive: true });
        mkdirSync(downloads, { recursive: true });
        cpSync(options.extensionDir, extCopy, { recursive: true });
        this.extensionDir = extCopy;
        this.port = await freePortInExtensionScanRange();
        const debugPort = await freeDebugPort();
        this.token = options.token && options.token.length > 0 ? options.token : DEFAULT_SANDBOX_TOKEN;
        let exe;
        try {
            exe = resolveChrome(options.browserExe);
        }
        catch (error) {
            await this.close();
            throw error;
        }
        this.server = new BridgeServer({
            port: this.port,
            token: this.token,
            shotsDir: this.shotsDir,
            log: (line) => this.log?.('[sandbox-bridge] ' + line),
        });
        await this.server.start();
        const args = [
            '--no-first-run',
            '--no-default-browser-check',
            '--user-data-dir=' + this.userDataDir,
            '--disable-extensions-except=' + extCopy,
            '--load-extension=' + extCopy,
            '--remote-debugging-port=' + String(debugPort),
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--disable-backgrounding-occluded-windows',
            '--disable-features=CalculateNativeWinOcclusion',
        ];
        if (this.mode === 'headless')
            args.push('--headless=new');
        args.push('about:blank');
        this.log?.('[sandbox] spawn ' + exe + ' bridge=' + this.port + ' debug=' + debugPort);
        this.child = spawn(exe, args, { detached: true, stdio: 'ignore' });
        this.child.unref();
        this.child.on('exit', (code) => {
            this.log?.('[sandbox] chrome exited code=' + String(code));
        });
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
            if (this.server.status.extensionConnected)
                break;
            await new Promise((r) => setTimeout(r, 250));
        }
        const st = this.status();
        if (!st.extensionConnected) {
            return { ...st, note: 'opened but extension did not hello within 15s (bridge port ' + String(this.port) + ')' };
        }
        return st;
    }
    async close() {
        const id = this.instanceId;
        const root = this.rootDir;
        const child = this.child;
        const windows = process.platform === 'win32';
        // 1) 原来的做法：Unix 上结束整个进程组；Windows 上 process.kill(-pid) 无效，只结束直接子进程。
        if (!windows) {
            try {
                if (child?.pid)
                    process.kill(-child.pid, 'SIGTERM');
            }
            catch {
                try {
                    child?.kill('SIGTERM');
                }
                catch { /* ignore */ }
            }
        }
        else if (child?.pid && child.exitCode === null && child.signalCode === null) {
            // 只在启动的进程还活着时按 pid 结束；已退出的 pid 可能已被系统复用，不能乱杀。
            killPid(child.pid, true, true);
        }
        // 2) 按本次临时目录找真正还在跑的 sandbox 浏览器进程（启动器已退出、主进程仍在的情况也能找到）。
        let leftover = [];
        if (root) {
            const deadline = Date.now() + (windows ? 8_000 : 4_000);
            let force = false;
            let quietSince;
            for (;;) {
                const pids = findSandboxPids(root).filter((pid) => pidAlive(pid));
                if (pids.length === 0) {
                    // 连续一段时间都没看到，才认为清干净（Edge 启动器可能稍后才拉起主进程）。
                    if (quietSince === undefined)
                        quietSince = Date.now();
                    if (Date.now() - quietSince >= (windows ? 1_000 : 300)) {
                        leftover = [];
                        break;
                    }
                }
                else {
                    quietSince = undefined;
                    for (const pid of pids)
                        killPid(pid, windows, force);
                }
                if (Date.now() >= deadline) {
                    leftover = findSandboxPids(root).filter((pid) => pidAlive(pid));
                    break;
                }
                await sleep(200);
                if (!windows && Date.now() > deadline - 2_000)
                    force = true;
            }
        }
        try {
            await this.server?.stop();
        }
        catch { /* ignore */ }
        this.instanceId = undefined;
        this.rootDir = undefined;
        this.server = undefined;
        this.child = undefined;
        this.port = undefined;
        this.token = undefined;
        this.userDataDir = undefined;
        this.shotsDir = undefined;
        this.extensionDir = undefined;
        // 3) 删临时目录；Windows 上进程刚退出时文件可能还被占用，重试几次。
        if (root && existsSync(root)) {
            for (let i = 0; i < 15 && existsSync(root); i += 1) {
                try {
                    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
                }
                catch { /* ignore */ }
                if (existsSync(root)) {
                    if (leftover.length > 0 || findSandboxPids(root).length > 0) {
                        for (const pid of findSandboxPids(root))
                            killPid(pid, windows, true);
                    }
                    await sleep(200);
                }
            }
        }
        const gone = !(root && existsSync(root));
        const stillRunning = root ? findSandboxPids(root).filter((pid) => pidAlive(pid)) : [];
        const procNote = stillRunning.length > 0 ? ('; browser processes still running: ' + stillRunning.join(',')) : '';
        return { env: 'sandbox', open: false, note: (id ? ('closed ' + id) : 'already closed') + (gone ? '; dir removed' : '; dir linger') + procNote };
    }
    async reset(options) {
        await this.close();
        return this.open(options);
    }
    get bridge() {
        return this.server;
    }
}
