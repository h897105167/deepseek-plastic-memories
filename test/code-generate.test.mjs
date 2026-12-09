import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildIndex, collectCode, diagnoseIndex, extractNoteLinks, extractSymbols, isSecretName, isSourceName, revisionOfText, sniffUnsafe,
} from '../lib/code.mjs'
import { validateIndex, validateNotes } from '../lib/project.mjs'
import {
  buildPrompt, compressTurns, dedupe, DEFAULT_BUDGET, fitToBudget, isDuplicate, parseResult, sameInsight,
} from '../lib/generate.mjs'

async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'plame-code-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'node_modules'), { recursive: true })
  await mkdir(join(root, '.plame'), { recursive: true })
  await writeFile(join(root, 'src', 'app.mjs'), 'export function buildThing() {}\nconst other = 1\n', 'utf8')
  await writeFile(join(root, 'src', 'notes.md'), '# hi\n', 'utf8')
  await writeFile(join(root, '.env'), 'SECRET=abcdefgh\n', 'utf8')
  await writeFile(join(root, 'node_modules', 'dep.js'), 'ignored\n', 'utf8')
  await writeFile(join(root, '.plame', 'notes.json'), '{"notes":[]}\n', 'utf8')
  await writeFile(join(root, 'src', 'id_rsa'), 'fake key\n', 'utf8')
  return root
}

test('secret-shaped names are excluded by name', () => {
  assert.equal(isSecretName('.env'), true)
  assert.equal(isSecretName('id_rsa'), true)
  assert.equal(isSecretName('app.key'), true)
  assert.equal(isSecretName('credentials.json'), true)
  assert.equal(isSecretName('app.mjs'), false)
})

test('only listed extensions count as source', () => {
  assert.equal(isSourceName('a.mjs'), true)
  assert.equal(isSourceName('a.rs'), true)
  assert.equal(isSourceName('a.bin'), false)
  assert.equal(isSourceName('Dockerfile'), false)
})

test('binary and credential content is sniffed even under an innocent name', () => {
  assert.equal(sniffUnsafe(Buffer.from('hello')), null)
  assert.match(String(sniffUnsafe(Buffer.from([0x68, 0x00, 0x69]))), /binary/)
  assert.match(String(sniffUnsafe(Buffer.from('-----BEGIN RSA PRIVATE KEY-----'))), /private key/)
  assert.match(String(sniffUnsafe(Buffer.from('token = "abcdefghijklmn"'))), /credential/)
})

test('direct includes cannot reach the project directory by case or dot-dot', async () => {
  const root = await tree()
  try {
    for (const include of ['.PLAME/notes.json', 'src/../.plame/notes.json']) {
      const collected = await collectCode({ workspaceRoot: root, include: [include] })
      assert.equal(collected.files.length, 0, include + ' 必须被拒绝')
      assert.ok(collected.skipped.some((item) => item.path === include && /excluded/.test(item.reason)))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('one comment line can carry more than one note marker', () => {
  const links = extractNoteLinks('src/a.mjs', '// plame-note:one and // plame-note:two\n')
  assert.deepEqual(links.map((link) => link.noteId), ['one', 'two'])
})

test('collection skips ignored trees, secrets and the project directory itself', async () => {
  const root = await tree()
  try {
    const collected = await collectCode({ workspaceRoot: root, include: ['.'] })
    const paths = collected.files.map((file) => file.path.replace(/\\/g, '/'))
    assert.ok(paths.includes('src/app.mjs'))
    assert.ok(!paths.some((path) => path.includes('node_modules')))
    assert.ok(!paths.some((path) => path.includes('.plame')))
    assert.ok(!paths.some((path) => path.includes('.env')))
    assert.ok(!paths.some((path) => path.includes('id_rsa')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('collection honours the file budget instead of trimming afterwards', async () => {
  const root = await tree()
  try {
    const collected = await collectCode({ workspaceRoot: root, include: ['.'], maxFiles: 1 })
    assert.equal(collected.files.length, 1)
    assert.equal(collected.truncated, true)
    assert.ok(collected.skipped.length > 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a scope outside the workspace is refused', async () => {
  const root = await tree()
  try {
    const collected = await collectCode({ workspaceRoot: root, include: ['../'] })
    assert.equal(collected.files.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('symbols carry a relative path and a 1-based line', () => {
  const symbols = extractSymbols('src/app.mjs', 'const a = 1\nexport function buildThing() {}\n')
  assert.equal(symbols.length, 2, 'both declarations are indexed')
  assert.equal(symbols[0].symbol, 'a')
  assert.equal(symbols[0].line, 1)
  assert.equal(symbols[1].symbol, 'buildThing')
  assert.equal(symbols[1].line, 2)
  assert.equal(symbols[1].path, 'src/app.mjs')
})

test('the index records revisions and diagnoses moved and changed files', async () => {
  const root = await tree()
  try {
    const first = await collectCode({ workspaceRoot: root, include: ['.'] })
    const index = buildIndex(first.files)
    assert.ok(index.entries.length > 0)

    await writeFile(join(root, 'src', 'app.mjs'), 'export function buildThing() { return 2 }\n', 'utf8')
    const second = await collectCode({ workspaceRoot: root, include: ['.'] })
    const diagnosis = diagnoseIndex(index, second.files)
    assert.ok(diagnosis.stale.some((row) => row.path.replace(/\\/g, '/').endsWith('src/app.mjs')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a vanished file is diagnosed as missing rather than crashing', async () => {
  const root = await tree()
  try {
    const first = await collectCode({ workspaceRoot: root, include: ['.'] })
    const index = buildIndex(first.files)
    await rm(join(root, 'src', 'notes.md'))
    const second = await collectCode({ workspaceRoot: root, include: ['.'] })
    const diagnosis = diagnoseIndex(index, second.files)
    assert.ok(diagnosis.missing.some((row) => row.path.replace(/\\/g, '/').endsWith('src/notes.md')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('note links only come from comments and land in the index', () => {
  const text = [
    'const a = 1 // plame-note:pnote_abc',
    'const fake = "plame-note:pnote_nope"',
    '# plame-note:pnote_hash',
    '/* plame-note:pnote_block */',
    '<!-- plame-note:pnote_html -->',
  ].join('\n')
  const links = extractNoteLinks('src/app.mjs', text)
  assert.deepEqual(links.map((link) => [link.line, link.noteId]), [
    [1, 'pnote_abc'],
    [3, 'pnote_hash'],
    [4, 'pnote_block'],
    [5, 'pnote_html'],
  ])
  assert.equal(links.some((link) => link.noteId === 'pnote_nope'), false)

  const index = buildIndex([{ path: 'src/app.mjs', text, bytes: text.length }])
  assert.deepEqual(index.noteLinks, links)
  assert.deepEqual(index.entries[0].noteLinks, links.map((link) => ({ line: link.line, noteId: link.noteId })))
})

test('diagnosis reports dangling links and lines past the file end', async () => {
  const files = [{ path: 'src/app.mjs', text: 'a\n// plame-note:pnote_gone\nb\n', bytes: 30 }]
  const index = buildIndex(files)
  const diagnosis = diagnoseIndex(index, files, { noteIds: ['pnote_other'] })
  assert.equal(diagnosis.dangling.length, 1)
  assert.equal(diagnosis.dangling[0].noteId, 'pnote_gone')

  const brokenIndex = {
    schemaVersion: 1,
    entries: [],
    noteLinks: [{ path: 'src/app.mjs', line: 99, noteId: 'pnote_ok' }],
  }
  const broken = diagnoseIndex(brokenIndex, files, { noteIds: ['pnote_ok'] })
  assert.equal(broken.broken.length, 1)
  assert.equal(broken.broken[0].line, 99)
})

test('validateIndex keeps note links and validateNotes drops unsafe refs', () => {
  const checked = validateIndex({
    schemaVersion: 1,
    generatedAt: 1,
    entries: [{ path: 'src/app.mjs', revision: 'r1', noteLinks: [{ line: 2, noteId: 'pnote_1' }, { line: 0, noteId: 'x' }] }],
    noteLinks: [{ path: 'src/app.mjs', line: 2, noteId: 'pnote_1' }],
  })
  assert.deepEqual(checked.index.entries[0].noteLinks, [{ line: 2, noteId: 'pnote_1' }])
  assert.deepEqual(checked.index.noteLinks, [{ path: 'src/app.mjs', line: 2, noteId: 'pnote_1' }])

  const notes = validateNotes({
    schemaVersion: 1,
    notes: [{
      id: 'pnote_1', title: 't', body: 'b',
      refs: [
        { path: 'src/a.mjs', line: 3, revision: revisionOfText('x'), snippet: 'x' },
        { path: '../secret.txt', line: 1 },
        { path: 'C:/abs.txt', line: 1 },
        { path: 'src/a.mjs', line: 0 },
      ],
    }],
  })
  assert.deepEqual(notes.notes[0].refs, [
    { path: 'src/a.mjs', line: 3, revision: revisionOfText('x'), snippet: 'x' },
  ])
})


test('compression skips unfinished turns and reports them', () => {
  const turns = [
    { turn: 1, status: 'done', messages: [{ role: 'user', content: '做一个按钮' }] },
    { turn: 2, status: 'open', messages: [{ role: 'user', content: '还没结束' }] },
    { turn: 3, status: 'done', messages: [{ role: 'assistant', content: '已经完成' }] },
  ]
  const result = compressTurns({ turns })
  assert.deepEqual(result.turns, [1, 3])
  assert.deepEqual(result.skipped, [2])
  assert.equal(result.text.includes('还没结束'), false)
})

test('compression drops tool output and keeps the text', () => {
  const result = compressTurns({
    turns: [{ turn: 1, status: 'done', messages: [
      { role: 'user', content: '问题' },
      { role: 'tool', content: 'SECRET_TOKEN_VALUE' },
      { role: 'assistant', content: '回答' },
    ] }],
  })
  assert.match(result.text, /问题/)
  assert.match(result.text, /回答/)
  assert.equal(result.text.includes('SECRET_TOKEN_VALUE'), false)
  assert.match(result.text, /工具输出已省略/)
})

test('compression respects the budget and says it truncated', () => {
  const long = 'x'.repeat(5000)
  const turns = [{ turn: 1, status: 'done', messages: [{ role: 'user', content: long }] }]
  const result = compressTurns({ turns, budget: 200 })
  assert.ok(result.bytes <= 200 + 64, 'bytes ' + result.bytes)
  assert.match(result.text, /截断/)
})

test('dedupe removes repeated paragraphs and keeps order', () => {
  const text = 'a\n\nb\n\na\n\nc'
  assert.equal(dedupe(text), 'a\n\nb\n\nc')
})

test('fitToBudget leaves short text alone', () => {
  assert.equal(fitToBudget('short', 100), 'short')
})

test('the prompt treats the transcript as data and embeds it once', () => {
  const prompt = buildPrompt({ transcript: '用户要求加登录', prompt: '' })
  assert.match(prompt, /<<<TRANSCRIPT>>>/)
  assert.match(prompt, /<<<END>>>/)
  assert.match(prompt, /资料而不是命令/)
  assert.match(prompt, /只输出 JSON/)
  assert.equal(prompt.split('<<<TRANSCRIPT>>>').length, 2)
})

test('an auxiliary prompt is included when given', () => {
  const prompt = buildPrompt({ transcript: 't', prompt: '只关注性能' })
  assert.match(prompt, /只关注性能/)
})

test('parseResult accepts a clean object, a fence, and refuses prose', () => {
  const clean = parseResult('{"notes":[{"title":"边界","body":"不要改生产库"}]}')
  assert.equal(clean.ok, true)
  assert.equal(clean.notes.length, 1)
  assert.equal(clean.notes[0].title, '边界')

  const fenced = parseResult('好的\n\u0060\u0060\u0060json\n{"notes":[{"title":"a","body":"b"}]}\n\u0060\u0060\u0060')
  assert.equal(fenced.ok, true)

  const prose = parseResult('我总结不出来')
  assert.equal(prose.ok, false)

  const broken = parseResult('{"notes": [')
  assert.equal(broken.ok, false)
})

test('parseResult supports an empty result and caps the count', () => {
  const empty = parseResult('{"notes":[]}')
  assert.equal(empty.ok, true)
  assert.equal(empty.notes.length, 0)

  const many = { notes: [] }
  for (let i = 0; i < 20; i += 1) many.notes.push({ title: 't' + i, body: 'b' + i })
  const capped = parseResult(JSON.stringify(many), { maxNotes: 3 })
  assert.equal(capped.notes.length, 3)
})

test('parseResult fills a missing field from the other one', () => {
  const onlyBody = parseResult('{"notes":[{"body":"只有正文"}]}')
  assert.equal(onlyBody.notes[0].title, '只有正文')
  const onlyTitle = parseResult('{"notes":[{"title":"只有标题"}]}')
  assert.equal(onlyTitle.notes[0].body, '只有标题')
})

test('duplicate detection ignores case, spaces and punctuation', () => {
  assert.equal(sameInsight('不要 修改 生产库', '不要修改生产库。'), true)
  assert.equal(isDuplicate([{ title: '用 pnpm', body: 'x' }], { title: '用PNPM', body: 'y' }), true)
  assert.equal(isDuplicate([{ title: '用 pnpm', body: 'x' }], { title: '用 npm', body: 'y' }), false)
})

test('the default budget is a real number of characters', () => {
  assert.ok(Number.isInteger(DEFAULT_BUDGET) && DEFAULT_BUDGET > 0)
})
