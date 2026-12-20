#!/usr/bin/env node
/**
 * build-pack.mjs — local build + pack for one dsh-browser-unified* package.
 *
 * Steps:
 *   1. ensure devDependencies exist (installs from the configured registry
 *      when node_modules/typescript or the @deepseek-ai peers are missing);
 *   2. compile src -> lib with the local TypeScript (no global tsc needed);
 *   3. `npm pack` into the package root and print the artifact path.
 *
 * Requires a writable npm cache; falls back to a package-local `.npm-cache`
 * directory so the script works even when the default cache is unwritable
 * (e.g. sandboxed CI). Run from the package directory:
 *
 *   node scripts/build-pack.mjs          # or: npm run build-pack
 *
 * Flags: --no-pack to stop after typecheck+compile.
 */

import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgDir = path.join(here, '..')
const cacheDir = path.join(pkgDir, '.npm-cache')
const noPack = process.argv.includes('--no-pack')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const tsc = path.join(pkgDir, 'node_modules', 'typescript', 'bin', 'tsc')

function run(command, args, options = {}) {
  console.log(`\n$ ${command} ${args.join(' ')}`)
  // .cmd scripts cannot be spawned directly on Windows; run them through a shell.
  const shell = process.platform === 'win32' && /npm(\.cmd)?$/.test(command)
  return execFileSync(command, args, { cwd: pkgDir, stdio: 'inherit', shell, ...options })
}

mkdirSync(cacheDir, { recursive: true })

const hasTs = existsSync(tsc)
const hasPeers = existsSync(path.join(pkgDir, 'node_modules', '@deepseek-ai', 'dsh-tools'))
if (!hasTs || !hasPeers) {
  console.log('\n[deps] missing typescript or @deepseek-ai peers — running npm install …')
  run(npm, ['install', '--no-audit', '--no-fund', `--cache=${cacheDir}`])
}

run(process.execPath, [tsc, '-p', 'tsconfig.json']) // typecheck + compile to lib/

// The browser client half ships as a hand-assembled module-loader bundle
// (client/client.js -> lib/client.js). No bundler needed; the source is plain
// JS in the required loader format (see file header).
const clientSrc = path.join(pkgDir, 'client', 'client.js')
const clientOut = path.join(pkgDir, 'lib', 'client.js')
if (existsSync(clientSrc)) {
  mkdirSync(path.dirname(clientOut), { recursive: true })
  copyFileSync(clientSrc, clientOut)
  console.log('\n[build-pack] copied client/client.js -> lib/client.js')
} else {
  console.warn('\n[build-pack] WARNING: client/client.js missing — package will ship without a client half')
}

// browser_sandbox 默认要找未打包扩展目录：源码树里在 ../../extension，装进 DSH 后那个相对位置不存在。
// 所以把仓库的 extension/ 拷进包内 extension/，安装后的 lib/../extension 就能找到（2026-12-17 Windows 回执问题 1）。
{
  const extSrc = path.resolve(pkgDir, '..', '..', 'extension')
  const extDst = path.join(pkgDir, 'extension')
  if (existsSync(path.join(extSrc, 'manifest.json'))) {
    rmSync(extDst, { recursive: true, force: true })
    cpSync(extSrc, extDst, { recursive: true })
    console.log('\n[build-pack] copied ../../extension -> extension/')
  } else if (!existsSync(path.join(extDst, 'manifest.json'))) {
    console.warn('\n[build-pack] WARNING: ../../extension missing — browser_sandbox will need autoLaunchExtensionDir')
  }
}

if (noPack) {
  console.log('\n[build-pack] compile done (--no-pack)')
  process.exit(0)
}

// Remove stale artifacts of this package before packing.
try {
  const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  for (const f of readdirSync(pkgDir)) {
    if (f.startsWith(pkgJson.name + '-') && f.endsWith('.tgz')) rmSync(path.join(pkgDir, f), { force: true })
  }
} catch { /* best-effort cleanup */ }

// 备份文件**绝不能**随包发出去（2026-10-09 实撞：`registry/issues/issues.json.bak-…` 被 npm pack
// 打进了 0.11.9）。这里 fail-closed：发现包目录里有 *.bak* 就停，并告诉人去哪儿放。
{
  const strays = []
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.npm-cache' || entry.name === '.git') continue
      const abs = path.join(dir, entry.name)
      const shown = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) walk(abs, shown)
      else if (/\.bak($|[-.])/i.test(entry.name)) strays.push(shown)
    }
  }
  try { walk(pkgDir, '') } catch { /* 目录不可读就不挡路 */ }
  if (strays.length > 0) {
    console.error('\n[build-pack] 拒绝打包：包目录里还有备份文件（它们会被 npm pack 带进产物）：')
    for (const f of strays) console.error('  - ' + f)
    console.error('把它们挪到仓库的 backups/ 下（例如 backups/registry-issues-<日期>/），再重新打包。')
    process.exit(1)
  }
}

run(npm, ['pack', '--pack-destination', pkgDir, `--cache=${cacheDir}`])

// X17：包内 `registry/` 是**唯一真源**；仓库根那两份（`design/registry.json`、
// `upstream-baseline.json`）在每次打包后同步成同一内容，防止再出现"根目录 20 条、
// 包内 34 条"这种两份互相矛盾的状态。测试 tests/registry-consistency.mjs 会钉住一致性。
{
  const repoRoot = path.resolve(pkgDir, '..', '..')
  const mirrors = [
    [path.join(pkgDir, 'registry', 'design', 'registry.json'), path.join(repoRoot, 'design', 'registry.json')],
    [path.join(pkgDir, 'registry', 'upstream-baseline.json'), path.join(repoRoot, 'upstream-baseline.json')],
  ]
  for (const [from, to] of mirrors) {
    try {
      if (!existsSync(from)) continue
      const body = readFileSync(from)
      const changed = !existsSync(to) || !readFileSync(to).equals(body)
      if (changed) {
        mkdirSync(path.dirname(to), { recursive: true })
        writeFileSync(to, body)
        console.log(`[build-pack] 同步镜像 ${path.relative(repoRoot, to)} ← ${path.relative(repoRoot, from)}`)
      }
    } catch (error) {
      console.warn(`[build-pack] 镜像同步失败（不影响产物）：${path.relative(repoRoot, to)} — ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

console.log('\n[build-pack] done — artifact in', pkgDir)
