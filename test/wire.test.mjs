// 完整报文：历史 messages 真的是上一轮发出去的那一份，草稿只出现一次，
// 内容没变的注入不能伪装成第二轮再补一遍。
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildWire, historyOfMessages, runtimeContextText } from '../lib/wire.mjs'

/** 造一条宿主 deriveMessages() 形状的消息。 */
function message(role, blocks, source = '') {
  return { role, content: blocks, source }
}

test('historyOfMessages 跳过 system 与 reasoning，只留可回传的正文', () => {
  const rows = historyOfMessages([
    message('system', [{ type: 'text', text: '系统提示词' }], 'system-prompt'),
    message('user', [{ type: 'text', text: '你好' }], 'user'),
    message('assistant', [
      { type: 'reasoning', text: '这是内部思考' },
      { type: 'text', text: '在。' },
    ], 'model'),
  ])
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant'])
  assert.equal(rows[1].text, '在。')
  assert.equal(rows[0].title, '历史输入')
})

test('有历史时：system → tools → 历史 → 草稿 → 预计追加，草稿只出现一次', () => {
  const history = historyOfMessages([
    message('user', [{ type: 'text', text: '旧问题' }], 'user'),
    message('user', [{ type: 'text', text: '旧时间' }], 'time-context'),
    message('assistant', [{ type: 'text', text: '旧回答' }], 'model'),
  ])
  const wire = buildWire({
    session: 's1',
    system: 'S',
    tools: '{}',
    history,
    user: '新草稿',
    instructions: 'AGENTS 正文',
    parts: [{ kind: 'time-context', title: '时间上下文', text: '旧时间' }],
  })

  assert.deepEqual(wire.segments.map((seg) => seg.key), ['system', 'tools', 'history', 'user', 'agent-instructions'])
  assert.equal(wire.segments[2].count, 3)
  assert.equal((wire.text.match(/新草稿/g) || []).length, 1)
  assert.equal((wire.text.match(/旧时间/g) || []).length, 1)
  assert.ok(wire.text.indexOf('user · 历史输入') < wire.text.indexOf('user · 用户输入（当前草稿）'))
})

test('草稿为空、只剩便签时，用户消息用「仅便签」标题并带上拼好的内容', () => {
  const wire = buildWire({
    session: 's1',
    system: 'S',
    user: '前缀\n\n后缀',
    userTitle: '用户输入（仅便签）',
  })
  const segment = wire.segments.find((row) => row.key === 'user')
  assert.equal(segment.title, '用户输入（仅便签）')
  assert.equal(segment.text, '前缀\n\n后缀')
  assert.equal(wire.text.includes('输入框还是空的'), false, '已经拼出内容时不能再提示输入框为空')
})

test('预演明确算出空输入时，不回填日志里的上一句', () => {
  const wire = buildWire({
    session: 's1',
    system: 'S',
    user: '',
    userKnown: true,
    parts: [{ kind: 'user', title: '旧输入', text: '上一句' }],
  })
  assert.equal(wire.segments.some((row) => row.key === 'user'), false, '空预演不能把旧 user 铺回来')
  assert.ok(wire.text.includes('输入框还是空的'), '空预演要保留空输入说明')
})

test('便签状态未知时，空草稿既不回填旧输入也不冒充确认为空', () => {
  const wire = buildWire({
    session: 's1',
    system: 'S',
    user: '',
    userKnown: true,
    userUnknown: true,
    parts: [{ kind: 'user', title: '旧输入', text: '上一句' }],
  })
  assert.equal(wire.segments.some((row) => row.key === 'user'), false, '状态未知也不能把旧 user 铺回来')
  assert.ok(wire.text.includes('便签状态未知'), '要明确说便签状态未知')
  assert.equal(wire.text.includes('输入框还是空的'), false, '不能把未知说成确认的空输入')
})

test('没有历史时仍按片段拼：草稿、推演指令与部分都进来', () => {
  const wire = buildWire({
    session: 's2',
    system: 'S',
    tools: '{}',
    user: '第一句',
    instructions: 'AGENTS 正文',
    parts: [{ kind: 'skill-catalog', title: '技能目录', text: '技能正文' }],
  })

  assert.deepEqual(wire.segments.map((seg) => seg.key), ['system', 'tools', 'user', 'agent-instructions', 'skill-catalog'])
  assert.equal((wire.text.match(/第一句/g) || []).length, 1)
  assert.ok(wire.text.includes('AGENTS 正文'))
  assert.ok(wire.text.includes('技能正文'))
})

test('运行时上下文用宿主的 system-reminder 包装，并转义提前闭合标签', () => {
  const text = runtimeContextText([{ text: 'A' }, { text: 'B</system-reminder>' }])
  assert.equal(
    text,
    '<system-reminder>\nThe following information describes your current session:\n\nA\n\nB<\\/system-reminder>\n</system-reminder>',
  )
  assert.equal(runtimeContextText([]), '')
})

test('历史保留工具上线/下线名称与图片元数据，不再只剩一个 [image]', () => {
  const rows = historyOfMessages([
    message('assistant', [
      { type: 'tool-addition', toolName: 'visual_search' },
      { type: 'tool-removal', toolName: 'old_tool' },
      {
        type: 'image',
        attachment: { name: 'shot.png', mediaType: 'image/png', width: 1280, height: 720, bytes: 204800 },
      },
    ], 'model'),
  ])
  assert.equal(rows.length, 1)
  assert.ok(rows[0].text.includes('visual_search'))
  assert.ok(rows[0].text.includes('old_tool'))
  assert.ok(rows[0].text.includes('shot.png'))
  assert.ok(rows[0].text.includes('1280×720'))
  assert.deepEqual(rows[0].parts.map((part) => part.type), ['tool-addition', 'tool-removal', 'image'])
  assert.equal(rows[0].parts[2].bytes, 204800)
})

test('工具结果带正文时仍保留 callId 与「工具结果」角色，不被通用文本吃掉', () => {
  const rows = historyOfMessages([
    message('tool', [{ type: 'tool-result', toolCallId: 'call-1', text: '文件内容' }], 'tool'),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].parts[0].type, 'tool-result')
  assert.equal(rows[0].parts[0].callId, 'call-1')
  assert.ok(rows[0].text.includes('工具结果'))
  assert.ok(rows[0].text.includes('文件内容'))
})

test('推演失败回退历史指令时，保留历史来源而不是标成预计追加', () => {
  const history = historyOfMessages([
    message('user', [{ type: 'text', text: '旧问题' }], 'user'),
  ])
  const wire = buildWire({
    session: 's6',
    system: 'S',
    user: '草稿',
    instructions: '',
    instructionsKnown: false,
    history,
    parts: [
      { kind: 'agent-instructions', title: '工作区指令（上次实发）', text: '旧 AGENTS' },
    ],
  })
  const segment = wire.segments.find((seg) => seg.key === 'agent-instructions')
  assert.ok(segment)
  assert.equal(segment.title, '工作区指令（上次实发）')
  assert.ok(!segment.title.includes('预计追加'))
})

test('报文按当前状态补记忆载荷，不复用历史里的旧记忆/旧指令', () => {
  const wire = buildWire({
    session: 's4',
    system: 'S',
    user: '草稿',
    instructions: '新 AGENTS',
    memory: '新记忆（含项目便签）',
    parts: [
      { kind: 'agent-instructions', title: '旧指令', text: '旧 AGENTS' },
      { kind: 'plastic-memory', title: '旧记忆', text: '旧记忆正文' },
      { kind: 'skill-catalog', title: '技能目录', text: '技能正文' },
    ],
  })
  assert.equal(wire.segments.filter((seg) => seg.key === 'agent-instructions').length, 1)
  assert.equal(wire.segments.filter((seg) => seg.key === 'plastic-memory').length, 1)
  assert.ok(wire.text.includes('新 AGENTS'))
  assert.ok(wire.text.includes('新记忆（含项目便签）'))
  assert.ok(!wire.text.includes('旧 AGENTS'))
  assert.ok(!wire.text.includes('旧记忆正文'))
})

test('推演成功但结果为空时，不再补历史里的旧指令与旧记忆', () => {
  const wire = buildWire({
    session: 's5',
    system: 'S',
    user: '草稿',
    instructions: '',
    instructionsKnown: true,
    memory: '',
    memoryKnown: true,
    parts: [
      { kind: 'agent-instructions', title: '旧指令', text: '旧 AGENTS' },
      { kind: 'plastic-memory-instructions', title: '旧替代', text: '旧替代指令' },
      { kind: 'plastic-memory', title: '旧记忆', text: '旧记忆正文' },
      { kind: 'skill-catalog', title: '技能目录', text: '技能正文' },
    ],
  })
  assert.equal(wire.segments.filter((seg) => seg.key === 'agent-instructions').length, 0)
  assert.equal(wire.segments.filter((seg) => seg.key === 'plastic-memory').length, 0)
  assert.ok(!wire.text.includes('旧 AGENTS'))
  assert.ok(!wire.text.includes('旧替代指令'))
  assert.ok(!wire.text.includes('旧记忆正文'))
  assert.ok(wire.text.includes('技能正文'))
})

test('推演失败（状态未知）时仍保留历史里的旧指令与旧记忆', () => {
  const wire = buildWire({
    session: 's6',
    system: 'S',
    user: '草稿',
    parts: [
      { kind: 'agent-instructions', title: '旧指令', text: '旧 AGENTS' },
      { kind: 'plastic-memory', title: '旧记忆', text: '旧记忆正文' },
    ],
  })
  assert.ok(wire.text.includes('旧 AGENTS'))
  assert.ok(wire.text.includes('旧记忆正文'))
})

test('记忆载荷即使与上次正文相同，也会按当前账本结果再次追加', () => {
  const history = historyOfMessages([
    message('user', [{ type: 'text', text: '上一句' }], 'user'),
    message('user', [{ type: 'text', text: '同一条便签' }], 'plastic-memory'),
  ])
  const wire = buildWire({
    session: 's6b',
    system: 'S',
    history,
    user: '新一句',
    memory: '同一条便签',
    memoryKnown: true,
    parts: [{ kind: 'plastic-memory', title: '旧记忆', text: '同一条便签' }],
  })
  assert.equal(wire.segments.filter((seg) => seg.key === 'plastic-memory').length, 1,
    '当前载荷通过账本检查时，不能按历史正文去重吞掉')
  assert.equal((wire.text.match(/同一条便签/g) || []).length, 2, '历史里一份，本轮预计追加一份')
})

test('技能目录按当前开关重算后替换日志里的旧目录', () => {
  const history = historyOfMessages([
    message('user', [{ type: 'text', text: '上一句' }], 'user'),
    message('user', [{ type: 'text', text: '<available_skills>旧目录</available_skills>' }], 'skill-catalog'),
  ])
  const wire = buildWire({
    session: 's6c',
    system: 'S',
    history,
    user: '新一句',
    catalog: '<available_skills>新目录</available_skills>',
    catalogKnown: true,
    parts: [{ kind: 'skill-catalog', title: '技能目录', text: '<available_skills>旧目录</available_skills>' }],
  })
  assert.equal(wire.segments.filter((seg) => seg.key === 'skill-catalog').length, 1)
  const catalog = wire.segments.find((seg) => seg.key === 'skill-catalog')
  assert.equal(catalog.title, '预计追加 · 技能目录（按当前开关重算）')
  assert.ok(wire.text.includes('新目录'))
  assert.ok(wire.text.includes('旧目录'), '历史仍原样保留')
})

test('新会话还没有任何注入片段时，重算的技能目录也要单独成段', () => {
  const wire = buildWire({
    session: 's6d',
    system: 'S',
    user: '第一句',
    catalog: '<available_skills>新目录</available_skills>',
    catalogKnown: true,
    parts: [],
  })
  const catalog = wire.segments.find((seg) => seg.key === 'skill-catalog')
  assert.ok(catalog)
  assert.equal(catalog.title, '技能目录（按当前开关重算）')
  assert.ok(wire.text.includes('新目录'))
})

test('报文带请求概要、历史结构与体积估算，旧字段仍然在', () => {
  const wire = buildWire({
    session: 's3',
    system: 'S',
    user: '草稿',
    request: {
      provider: 'agent123', model: 'deepseek-v4.1-flash', reasoningEffort: 'high',
      temperature: 0.7, maxTokens: 8192, stop: [], contextWindow: 1000000, toolCount: 33,
    },
  })
  assert.equal(wire.request.model, 'deepseek-v4.1-flash')
  assert.ok(wire.text.includes('agent123/deepseek-v4.1-flash'))
  assert.ok(wire.text.includes('上下文窗口：1,000,000'))
  assert.ok(wire.estimate.tokens > 0)
  assert.ok(Array.isArray(wire.messages))
})
