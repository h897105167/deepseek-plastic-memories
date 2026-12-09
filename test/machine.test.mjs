// 本机提示词：指令文件的发现/读写，以及部署人设段的运行时改写。
//
// 这一组钉住四条口径：
// 1. 发现顺序与宿主一致：本机全局 → 共享 → 项目根 → 工作目录；
// 2. 只允许写宿主真的会读取的候选，拒绝任意路径；
// 3. 冲突按内容哈希判，不按 mtime；
// 4. 改写只替换装配瀑布的正文；complete 段与本插件自己的子会话不动。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MACHINE_EXTRA_SECTION, ancestorChain, createMachinePrompt,
  listInstructionFiles, writeInstructionFile,
} from '../lib/machine.mjs'

/** 造一个临时世界：home、agents、workspace。 */
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pm-machine-'))
  const home = join(root, 'home')
  const agents = join(root, 'agents')
  const workspace = join(root, 'work')
  await mkdir(join(workspace, '.git'), { recursive: true })
  await mkdir(join(workspace, 'sub'), { recursive: true })
  await mkdir(home, { recursive: true })
  await mkdir(agents, { recursive: true })
  const old = { home: process.env.DSH_HOME, agents: process.env.DSH_AGENTS_HOME }
  process.env.DSH_HOME = home
  process.env.DSH_AGENTS_HOME = agents
  return {
    root, home, agents, workspace,
    async close() {
      if (old.home === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = old.home
      if (old.agents === undefined) delete process.env.DSH_AGENTS_HOME
      else process.env.DSH_AGENTS_HOME = old.agents
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('指令文件按宿主的读取顺序列出，全局在前、工作目录在后', async () => {
  const box = await world()
  try {
    await writeFile(join(box.home, 'AGENTS.md'), '全局规则\n', 'utf8')
    await writeFile(join(box.workspace, 'AGENTS.md'), '项目规则\n', 'utf8')
    await writeFile(join(box.workspace, 'sub', 'AGENTS.md'), '子目录规则\n', 'utf8')
    const listed = await listInstructionFiles(join(box.workspace, 'sub'))
    assert.equal(listed.projectRoot, box.workspace)
    const order = listed.files.map((file) => file.display)
    assert.deepEqual(order, ['$DSH_HOME/AGENTS.md', '$DSH_AGENTS_HOME/AGENTS.md', 'AGENTS.md', 'sub/AGENTS.md'])
    assert.equal(listed.files[0].scope, 'user')
    assert.equal(listed.files[1].scope, 'shared')
    assert.equal(listed.files[1].exists, false, '共享全局缺失时给新建落点')
    assert.equal(listed.files[2].scope, 'project')
    assert.equal(listed.files[3].text, '子目录规则\n')
  } finally {
    await box.close()
  }
})

test('项目目录就在 home 下面时，项目 AGENTS.md 仍按项目作用域算', async () => {
  const box = await world()
  try {
    const project = join(box.home, 'work-project')
    await mkdir(join(project, '.git'), { recursive: true })
    await writeFile(join(project, 'AGENTS.md'), '项目规则\n', 'utf8')
    await writeFile(join(box.home, 'AGENTS.md'), '全局规则\n', 'utf8')
    const listed = await listInstructionFiles(project)
    const projectFile = listed.files.find((file) => file.path === join(project, 'AGENTS.md'))
    assert.ok(projectFile, '项目文件应在列表里')
    assert.equal(projectFile.scope, 'project', '不能因为路径在 home 下面就被当成全局')
    assert.equal(projectFile.display, 'AGENTS.md')
    const globalFile = listed.files.find((file) => file.path === join(box.home, 'AGENTS.md'))
    assert.equal(globalFile.scope, 'user', 'home 根目录的固定候选仍是全局')
  } finally {
    await box.close()
  }
})

test('不存在的项目根 AGENTS.md 仍作为新建落点出现', async () => {
  const box = await world()
  try {
    const listed = await listInstructionFiles(box.workspace)
    const project = listed.files.find((file) => file.display === 'AGENTS.md')
    assert.ok(project, '项目根的 AGENTS.md 应该在列表里')
    assert.equal(project.exists, false)
    assert.equal(project.canCreate, true)
  } finally {
    await box.close()
  }
})

test('写入只接受宿主会读取的候选，任意路径被拒绝', async () => {
  const box = await world()
  try {
    await assert.rejects(
      writeInstructionFile({ workspace: box.workspace, path: join(box.workspace, 'evil.txt'), text: 'x' }),
      /不是宿主会读取的指令文件/,
    )
    const saved = await writeInstructionFile({
      workspace: box.workspace,
      path: join(box.workspace, 'AGENTS.md'),
      text: '用 pnpm。\n',
    })
    assert.equal(saved.exists, true)
    assert.equal(saved.text, '用 pnpm。\n')
  } finally {
    await box.close()
  }
})

test('冲突按内容哈希判：内容没变、只被碰了 mtime 也能保存', async () => {
  const box = await world()
  try {
    const path = join(box.workspace, 'AGENTS.md')
    const first = await writeInstructionFile({ workspace: box.workspace, path, text: 'v1\n' })
    // 模拟外部编辑器「另存为同样内容」：mtime 变了，哈希没变。
    await writeFile(path, 'v1\n', 'utf8')
    const second = await writeInstructionFile({
      workspace: box.workspace, path, text: 'v2\n', expectedRevision: first.revision,
    })
    assert.equal(second.text, 'v2\n')
    await assert.rejects(
      writeInstructionFile({ workspace: box.workspace, path, text: 'v3\n', expectedRevision: first.revision }),
      (error) => error.code === 'conflict',
    )
  } finally {
    await box.close()
  }
})

test('ancestorChain 在项目根之外只回落到项目根', () => {
  const root = process.platform === 'win32' ? 'C:\\a\\proj' : '/a/proj'
  const cwd = process.platform === 'win32' ? 'C:\\a\\proj\\sub\\deep' : '/a/proj/sub/deep'
  const chain = ancestorChain(root, cwd)
  assert.deepEqual(chain, process.platform === 'win32'
    ? ['C:\\a\\proj', 'C:\\a\\proj\\sub', 'C:\\a\\proj\\sub\\deep']
    : ['/a/proj', '/a/proj/sub', '/a/proj/sub/deep'])
  assert.deepEqual(ancestorChain(root, process.platform === 'win32' ? 'D:\\other' : '/other'), [root])
})

test('工作目录很深时，层数上限仍保留项目根和工作目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-deep-'))
  try {
    const parts = Array.from({ length: 12 }, (_, index) => 's' + (index + 1))
    const cwd = join(root, ...parts)
    const chain = ancestorChain(root, cwd)
    assert.equal(chain.length, 8)
    assert.equal(chain[0], root)
    assert.equal(chain[chain.length - 1], cwd)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('项目根同时是工作目录时，作用域标签能看出双重身份', async () => {
  const box = await world()
  try {
    const listed = await listInstructionFiles(box.workspace)
    const project = listed.files.find((file) => file.display === 'AGENTS.md')
    assert.equal(project.label, '项目根 · 工作区')
  } finally {
    await box.close()
  }
})

test('部署人设改写替换正文，本机补充追加在末尾，恢复后回到原文', async () => {
  const box = await world()
  try {
    const file = join(box.root, 'machine-prompt.json')
    const machine = createMachinePrompt({ file, log: () => {} })
    await machine.load()
    const snapshot = {
      sections: [
        { name: 'harness:identity', order: 900, text: 'identity' },
        { name: 'deployment:persona-prefix', order: 1000, text: '你是编码助手。' },
        { name: 'deployment:persona-suffix', order: 10200, text: '' },
      ],
    }
    let rows = machine.rows(snapshot)
    assert.equal(rows[0].baseText, '你是编码助手。')
    assert.equal(rows[0].edited, false)

    await machine.save({ section: 'deployment:persona-prefix', text: '你是塑料记忆助手。', enabled: true })
    await machine.save({ section: MACHINE_EXTRA_SECTION, text: '先说结论。', enabled: true })
    const applied = machine.apply(snapshot, { own: false })
    assert.equal(applied.sections.find((s) => s.name === 'deployment:persona-prefix').text, '你是塑料记忆助手。')
    assert.equal(applied.sections.find((s) => s.name === MACHINE_EXTRA_SECTION).order, 10201)
    assert.equal(applied.sections.find((s) => s.name === MACHINE_EXTRA_SECTION).text, '先说结论。')

    // 本插件自己的子会话不应用改写。
    const own = machine.apply(snapshot, { own: true })
    assert.equal(own.sections.find((s) => s.name === 'deployment:persona-prefix').text, '你是编码助手。')
    assert.equal(own.sections.some((s) => s.name === MACHINE_EXTRA_SECTION), false)

    // complete 段会在装配之后被宿主恢复，这里不假装改写成功。
    const complete = machine.apply({
      sections: [{ name: 'deployment:persona-prefix', order: 1000, text: '原文', complete: true }],
    }, { own: false })
    assert.equal(complete.sections[0].text, '原文')

    rows = machine.rows(snapshot)
    assert.equal(rows[0].edited, true)
    assert.equal(rows[0].effectiveText, '你是塑料记忆助手。')

    await machine.reset('deployment:persona-prefix')
    const restored = machine.apply(snapshot, { own: false })
    assert.equal(restored.sections.find((s) => s.name === 'deployment:persona-prefix').text, '你是编码助手。')
  } finally {
    await box.close()
  }
})
