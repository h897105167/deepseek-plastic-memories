import test from 'node:test'
import assert from 'node:assert/strict'

import {
  clip, mergeShort, proposeNotes, splitBlocks, splitList, splitLong, stripInline, titleOf,
} from '../lib/slice.mjs'

test('blocks split on blank lines and keep a fenced code block whole', () => {
  const text = [
    '开头一段。',
    '',
    '```js',
    'const a = 1',
    '',
    'const b = 2',
    '```',
    '',
    '结尾一段。',
  ].join('\n')
  const blocks = splitBlocks(text)
  assert.equal(blocks.length, 3)
  assert.match(blocks[1], /const a = 1[\s\S]*const b = 2/, '代码块中间的空行不能切开')
  assert.match(blocks[1], /^```js/)
})

test('only top-level list items split; nested lines follow their item', () => {
  const block = [
    '- 第一条：用 pnpm',
    '  说明行，缩进两级',
    '- 第二条：不要 npm',
  ].join('\n')
  const parts = splitList(block)
  assert.equal(parts.length, 2)
  assert.match(parts[0], /说明行/, '缩进说明属于第一条')
  assert.doesNotMatch(parts[1], /说明行/)
})

test('a leading paragraph stays with the list when both are present', () => {
  const parts = splitList('先看这几条：\n- a\n- b')
  assert.equal(parts.length, 3)
  assert.equal(parts[0], '先看这几条：')
})

test('a long block splits at sentence ends and respects the ceiling', () => {
  const sentence = '这是一个足够长的句子，用来测试切分是否在句末停下。'
  const block = sentence.repeat(8)
  const parts = splitLong(block, 100)
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.ok(part.length <= 100, '每一段都不超过上限：' + part.length)
    assert.ok(part.endsWith('。'), '切点落在句末：' + part.slice(-3))
  }
  assert.equal(parts.join('').replace(/\s/g, ''), block.replace(/\s/g, ''), '拼回去不丢字')
})

test('a single sentence longer than the ceiling is hard-split, never dropped', () => {
  const block = '长'.repeat(250)
  const parts = splitLong(block, 100)
  assert.equal(parts.length, 3)
  assert.equal(parts.join(''), block)
})

test('short fragments merge backwards, but list items never merge', () => {
  const merged = mergeShort(['这是一段完整的话，长度足够，不会被并走。', '短句。'])
  assert.equal(merged.length, 1)
  assert.match(merged[0], /短句。/)

  const items = mergeShort(['- a', '- b'])
  assert.equal(items.length, 2)
})

test('titles come from headings, list items, first sentences, then a fallback', () => {
  assert.equal(titleOf('## 工作方式\n正文'), '工作方式')
  assert.equal(titleOf('- 用 pnpm 而不是 npm 安装依赖'), '用 pnpm 而不是 npm 安装依赖')
  assert.equal(titleOf('先读文件。再改文件。'), '先读文件。')
  assert.equal(titleOf('`code`'), 'code', '行内标记不进标题')
  assert.equal(titleOf('', 2), '段落 3')
})

test('titles are clipped so a long first line cannot flood the panel', () => {
  const title = titleOf('这是一个非常长的句子'.repeat(10))
  assert.ok(title.length <= 28, '标题长度：' + title.length)
  assert.ok(title.endsWith('…'))
})

test('stripInline removes emphasis, code ticks and link targets', () => {
  assert.equal(stripInline('**粗**与`码`和[文字](https://x)'), '粗与码和文字')
})

test('clip keeps short text and marks the cut', () => {
  assert.equal(clip('abc', 10), 'abc')
  assert.equal(clip('abcdef', 4), 'abc…')
})

test('a markdown section becomes several notes whose bodies reconstruct the text', () => {
  const text = [
    '# 工作方式',
    '',
    '改文件前先读原文，不要凭记忆改。',
    '',
    '## 工具偏好',
    '',
    '- 搜索用 rg，不要用 grep',
    '- 构建用 pnpm，不要用 npm',
  ].join('\n')
  const notes = proposeNotes(text)
  assert.ok(notes.length >= 3, '至少切成标题、说明、两条列表：' + notes.length)
  for (const note of notes) {
    assert.ok(note.title.length > 0)
    assert.ok(note.body.length > 0)
    assert.equal(note.chars, note.body.length)
  }
  const joined = notes.map((note) => note.body).join('\n')
  for (const phrase of ['工作方式', '改文件前先读原文', '搜索用 rg', '构建用 pnpm']) {
    assert.ok(joined.includes(phrase), '拼回去要包含：' + phrase)
  }
})

test('empty or whitespace text proposes nothing', () => {
  assert.deepEqual(proposeNotes(''), [])
  assert.deepEqual(proposeNotes('   \n\n  '), [])
})

test('the proposal limit caps a huge section', () => {
  const notes = proposeNotes(Array.from({ length: 200 }, (_, i) => '- 第 ' + String(i) + ' 条规则').join('\n'), { limit: 5 })
  assert.equal(notes.length, 5)
})
