// 来源归属：本插件只是段名的消费者，扫描时必须跳过自己的包根。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { scanOwnership } from '../lib/owner-scan.mjs'

test('归属扫描跳过本插件自己，内核段不会被记成插件提供', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-owner-self-'))
  const previous = process.env.DSH_HOME
  try {
    const kernel = join(root, 'kernel')
    const pkg = join(kernel, 'dsh-system-prompt')
    await mkdir(pkg, { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-system-prompt' }))
    await writeFile(join(pkg, 'index.mjs'), 'export const section = "deployment:persona-prefix"\n')

    const home = join(root, 'home')
    const selfDir = join(home, 'profiles', 'default', 'node_modules', 'deepseek-plastic-memories')
    const other = join(home, 'profiles', 'default', 'node_modules', 'demo-plugin')
    await mkdir(selfDir, { recursive: true })
    await mkdir(other, { recursive: true })
    for (const [dir, name] of [[selfDir, 'deepseek-plastic-memories'], [other, 'demo-plugin']]) {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name }))
      await writeFile(join(dir, 'index.mjs'), 'export const section = "deployment:persona-prefix"\n')
    }
    process.env.DSH_HOME = home

    const result = await scanOwnership({ kernelRoot: kernel, selfDir })
    const owners = result.sections['deployment:persona-prefix'] || []
    assert.equal(owners.some((entry) => entry.name === 'deepseek-plastic-memories'), false)
    assert.equal(owners.some((entry) => entry.kind === 'kernel'), true)
    assert.equal(owners.some((entry) => entry.name === 'demo-plugin'), true)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(root, { recursive: true, force: true })
  }
})
