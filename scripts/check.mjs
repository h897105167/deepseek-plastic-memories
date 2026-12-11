/**
 * Static gate for the plugin.
 *
 * Two kinds of check run here. Every JavaScript file must parse, which catches the
 * bracket mistakes that a dynamic import would only surface at load time inside
 * the user's host. And a handful of invariants must hold in the tree itself:
 * the delivery of one payload per request, the absence of a TypeScript build step,
 * the declared client half, and the required directory name.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.argv[2] ?? '.'
const failures = []
const notes = []

/** Walk the tree, skipping dependencies and dot directories. */
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    const info = statSync(path)
    if (info.isDirectory()) walk(path, out)
    else out.push(path)
  }
  return out
}

const files = walk(root)
const jsFiles = files.filter((path) => /\.(mjs|js)$/.test(path))

for (const file of jsFiles) {
  // Some hosts disallow child-process pipes. Keep syntax diagnostics on the inherited terminal.
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' })
  if (result.status !== 0) {
    const detail = result.error?.message ?? result.signal ?? ('exit ' + result.status)
    failures.push('syntax: ' + relative(root, file) + ' (' + detail + ')')
  }
}
notes.push('parsed ' + jsFiles.length + ' JavaScript files')

const read = (name) => readFileSync(join(root, name), 'utf8')

// The manifest must declare the browser half, or the host never serves the panel.
const manifest = JSON.parse(read('package.json'))
if (manifest.dsh?.client?.platform !== 'web') {
  failures.push('package.json must declare dsh.client.platform = web')
}
for (const script of ['check', 'test']) {
  if (typeof manifest.scripts?.[script] !== 'string') failures.push('package.json is missing the "' + script + '" script')
}
if (manifest.type !== 'module') failures.push('package.json must set type = module')

// No TypeScript build chain: the whole point is a pure-JS plugin.
for (const name of ['tsconfig.json', 'pnpm-lock.yaml', 'package-lock.json']) {
  if (files.some((path) => path.endsWith(name))) failures.push('unexpected build artifact: ' + name)
}

const index = read('index.mjs')
const guard = (needle, why) => {
  if (!index.includes(needle)) failures.push('index.mjs must contain ' + JSON.stringify(needle) + ' (' + why + ')')
}

guard("ctx.on('agent/pre-step'", 'injection rides the real host hook')
guard('previewPayload', 'one compiled payload per request')
guard('commitDelivery', 'delivery is recorded only after the payload is admitted')
// 自动生成已按用户要求移除：generation 只保留面板里的手动入口，任何轮次钩子
// 都不许再自动入队。
const stoppingHook = index.match(/ctx\.on\('agent\/turn-stopping'[\s\S]*?\}\), 'plastic-memories: goal review'/)?.[0]
if (!stoppingHook || stoppingHook.includes('generator.submit') || !stoppingHook.includes('goalTurns.get')) {
  failures.push('turn-stopping must review delivered goals only, never enqueue generic notes')
}
guard('createSkillGate', 'skills are gated per agent')
guard('createGenerator', 'background generation is wired')
guard("kind: 'exact'", 'panel routes register as exact paths')
// Reordering is one primitive over two independently numbered lists. The two
// key-arithmetic moves it replaced could tie, and a tie moved the note the wrong way.
guard('moveItem', 'one reorder primitive instead of two key-arithmetic moves')
// A conflict means the file changed under the cache. Without dropping it the panel
// re-reads the stale revision, every later write conflicts, and nothing can be saved.
guard('if (error instanceof ConflictError) cache = null', 'a conflict must drop the stale cache')
// The perspective shows the whole request, not only the assembled system prompt:
// AGENTS.md, the skill catalog and other plugins' injections arrive as session
// messages, and tool declarations ride the request beside the prompt.
guard('collectParts(', 'the perspective reads the parts outside the system prompt')
guard('toolPartOf(', 'tool declarations are read beside the prompt')
// The host only republishes the catalog at the start of a step, so a switch would
// look dead for a whole turn. The panel recomputes it from the live snapshot instead.
guard('liveCatalog(', 'the skill catalog is recomputed from the live switch')
// The cache must follow the file, not only a rejected write: read() compares the file
// fingerprint (inode / size / mtime / ctime) and reloads when it changed underneath.
guard('fileStamp(', 'read() must notice an external edit before serving the cache')

// The generator must never be reachable from an unfinished turn or from itself.
const generator = read('lib/generator.mjs')
if (!index.includes('isOwn(sessionId)')) {
  failures.push('injection and generation must skip this plugin\'s own sessions')
}
if (!generator.includes('未结束的对话轮次不能用于生成')) {
  failures.push('generation must refuse an unfinished turn')
}
if (!generator.includes('createAgent(')) {
  failures.push('generation must create a real isolated agent through the host factory')
}
// The gate must deny by shadowing, not by omission: a missing entry falls through
// to the outer layer and would leave the skill usable.
const gate = read('lib/skill-gate.mjs')
if (!gate.includes('modelInvocable: false')) {
  failures.push('skill gate must register same-name deny entries')
}
if (/if \(allowed\.size === 0\) return \[\]/.test(gate)) {
  failures.push('an empty switch table must mean all-disabled, not all-allowed')
}

// Paging has to live on the host, so the panel can never receive the whole library.
const client = read('client.js')
if (!client.includes('PAGE_SIZE')) failures.push('client.js must page through the host')
if (/\.slice\(0,\s*0\)/.test(client)) failures.push('client.js looks like it hides rows instead of paging')
// The panel says only "beside which row". Saying "to the end" for the last visible row
// threw notes past the rows the panel had not loaded, where the user could not see them.
if (!client.includes("call('/plastic-memories/move'")) failures.push('client.js must reorder through /plastic-memories/move')
// A hover line above the payload pushed the text below it up and down on every
// pointer move; the highlight alone is the feedback.
if (client.includes("'高亮：'")) failures.push('client.js must not print a hover line above the payload')
// The catalog card must be the recomputed one, and a skill row must report hover by
// name so the matching catalog line lights up.
if (!client.includes('catalogCard(')) failures.push('client.js must render the live catalog card')
// 设置页是常驻渲染的，组件少一个就会整个面板 ReferenceError。
for (const name of ['ProbePanel', 'LabelSettingsPanel', 'SettingsPage']) {
  if (!client.includes('function ' + name + '(')) failures.push('client.js must define ' + name + '()')
}
// 任何大写组件只要被 e(...) 引用就必须有声明；删页面时最容易漏掉被别的页调用的子组件。
{
  const used = new Set([...client.matchAll(/\be\(([A-Z][A-Za-z0-9_]*)\s*,/g)].map((match) => match[1]))
  const defined = new Set([...client.matchAll(/(?:function|var|const|let)\s+([A-Z][A-Za-z0-9_]*)/g)].map((match) => match[1]))
  for (const name of used) {
    if (!defined.has(name)) failures.push('client.js references undefined component ' + name)
  }
}
if (!client.includes('{ skill: name }')) failures.push('client.js must report skill hover by name')
if (!client.includes('lightsSkill(')) failures.push('client.js must highlight the matching catalog line')
// Dragging to the edge of the list must scroll the list; otherwise rows below the
// fold cannot be reached by dragging at all.
if (!client.includes('edgeScroll(')) failures.push('client.js must scroll the list when a drag reaches its edge')
if (!client.includes('requestAnimationFrame(scrollTick)')) failures.push('client.js must run the edge scroll per frame')
// 自动生成便签已按用户要求移除：面板里不许再有开关或队列轮询，避免又长回来。
if (client.includes("title: '自动生成'")) failures.push('client.js must not render the auto-generation block')
if (client.includes('act0.queue(')) failures.push('client.js must not poll the generation queue')
if (!generator.includes('startedAt: row.startedAt')) failures.push('the generation queue view must expose startedAt')

// The directory name is part of the product contract.
const project = read('lib/project.mjs')
if (!project.includes("'.plame'")) failures.push("lib/project.mjs must use the .plame/ directory name")

// 右栏两页：发送（这一轮发出去的）与历史（这场对话发生过的）。两页都得在，历史页
// 还得真的能定位到宿主那一轮——否则「点消息转到该轮」只是一句文案。
for (const needle of ['pm-rail__seg', "'发送'", "'历史'", 'HistoryPage']) {
  if (!client.includes(needle)) failures.push('client.js must split the right rail into two pages (missing ' + needle + ')')
}
if (client.includes('HistoryCard')) failures.push('the collapsible history card must give way to the history page')
if (!client.includes('[data-chat-turn="')) failures.push('client.js must locate the host turn by its data-chat-turn marker')
if (!client.includes('jumpToHostTurn(')) failures.push('client.js must jump to the host turn, not only scroll the panel')
if (!client.includes('data-pm-flash')) failures.push('a jump must flash the landed turn')
if (!client.includes('pm-hist__pick')) failures.push('history rounds must be selectable')
if (client.includes('重新读取')) failures.push('the history page must follow on its own, without a manual reload')
// 生成条：用户提示词留空时用设置里的默认值，按钮与状态都在这条上。
for (const needle of ["'/plastic-memories/label'", "'生成标签'", 'pm-labelbar', '留空用设置里的默认提示词']) {
  if (!client.includes(needle)) failures.push('client.js must expose the label composer (missing ' + needle + ')')
}
// 默认提示词只有一份，在 skill 里。客户端再抄一份，两边就会各说各话。
if (client.includes('把这几轮对话收成 1–5 个标签')) failures.push('the default label prompt lives in skills/label/SKILL.md only')

const label = read('lib/label.mjs')
for (const needle of ['parseLabels(', 'buildLabelPrompt(', 'createLabelStore(', 'createLabeler(']) {
  if (!label.includes(needle)) failures.push('lib/label.mjs must contain ' + needle)
}
if (!label.includes('FALLBACK_PROMPT')) failures.push('lib/label.mjs must fall back when the skill cannot be read')
if (!label.includes('<<<TURNS>>>')) failures.push('label prompts must fence the transcript as data')
if (!index.includes("route('/plastic-memories/labels'")) failures.push('index.mjs must serve the label library')
if (!index.includes("route('/plastic-memories/label'")) failures.push('index.mjs must serve the label job')
if (!index.includes('registerLabelerPreset(')) failures.push('labels must run in a dedicated isolated preset')
if (!index.includes('labelerPreset.ok')) failures.push('labels must refuse to run when the preset could not be registered')
if (!index.includes('buildHistory(events, { maxTurns: Number.MAX_SAFE_INTEGER })')) failures.push('labels must read turns from the host log, not from the client')

// skill 文件是标签提示词的唯一来源：两个标记块缺一个，运行时就只能回落到内置文案。
const labelSkill = read('skills/label/SKILL.md')
for (const mark of ['<!-- default-prompt -->', '<!-- /default-prompt -->', '<!-- contract -->', '<!-- /contract -->']) {
  if (!labelSkill.includes(mark)) failures.push('skills/label/SKILL.md is missing ' + mark)
}

if (failures.length === 0) {
  for (const note of notes) console.log('ok  ' + note)
  console.log('ok  manifest, hook wiring, paging, isolation guards and .plame/ name')
  console.log('check passed')
  process.exit(0)
}

for (const failure of failures) console.error('FAIL ' + failure)
console.error(failures.length + ' check failure(s)')
process.exit(1)
