import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { createDouyinWrite } from '../lib/adapters/douyin-write.mjs'

const id = '9876543210987654321'
const chatId = `group:${id}`
const intent = { origin: 'inbound-group', target: { platform: 'douyin', kind: 'group', chatId }, payload: { text: '收到' } }
function fixture(config = {}, drift = false, realPage = false) {
  const state = { opens: 0, sends: 0, text: '', active: '', self: '44', selected: [], history: 0 }
  // realPage：2026-12-28 实号页面的样子，没有 currentUserId，自己的 uid 在 conversation.member.uid（BigInt），字段名 conversationId/conversationType
  const row = (id, type, unreadCount = 1) => ({
    __reactFiber$test: { memoizedProps: realPage
      ? { conversation: { conversationId: id, conversationType: type, unreadCount, member: state.self ? { uid: BigInt(state.self) } : null, coreInfo: { name: '鱼群' } } }
      : { currentUserId: state.self, conversation: { id, type, unreadCount, name: '鱼群' } } },
    getBoundingClientRect: () => ({ height: 60, width: 200 }),
    setAttribute() { state.mark = id }, removeAttribute() {},
  })
  const rows = [row('0:1:111:222', 1), row('99', undefined), row('100', 2, 0), row(id, 2)]
  const message = (serverId, createdAt, sender, text, conversationId = state.active) => ({
    __reactFiber$test: { memoizedProps: { message: { serverId, createdAt, sender, conversationId, isMyMessage: sender === '44',
      senderInfo: { nickname: '小鱼' }, parsedContent: { text, at_users: [{ uid: '44' }] } } } },
    querySelectorAll: () => [], querySelector: () => null, getAttribute: () => '',
  })
  const document = { querySelectorAll: (s) => {
    if (s.includes('conversation-item')) return rows
    if (s.includes('editor-kit')) return [row(state.active, 2)]
    if (s === 'div') return [
      ...Array.from({ length: state.history }, (_, i) => message(`old${i}`, i + 1, '33', '旧消息')),
      message('foreign', 100, '9', '别的群', '101'), message('in', 200, '33', '你好'), message('out', 300, '44', '收到'),
    ]
    return []
  } }
  const page = {
    url: () => 'https://www.douyin.com/user/self',
    click: async (s) => { if (s.includes('data-fish-group')) { state.active = state.mark; state.selected.push(state.mark) } },
    insertText: async (text) => { state.text = text; if (drift) state.active = '101' },
    type: async () => { state.sends++ },
    evaluate: async (s) => {
      if (s.includes('function groupDom') || s.includes('serverId')) return runInNewContext(s, { document })
      if (s.includes('innerText')) return state.text
      return false
    },
  }
  const writer = createDouyinWrite({ config: { douyin: true, dmAutoReply: false, douyinOwner: 'owner-sec-uid', ...config },
    clock: { now: () => 300 }, sleep: async () => {}, panelWaitMs: 0, confirmTimeoutMs: 0,
    platformAccounts: { withPage: async (_, work) => { state.opens++; return work(page) } } })
  return { writer, page, state, rows, row }
}

test('群读取独立于主人私信，仅收群 ID 一致的消息，保留群成员身份', async () => {
  const { writer, page } = fixture()
  assert.equal(writer.readOwnerDm.ready(), true)
  const { messages, conversations } = await writer.readOwnerDm(page)
  assert.deepEqual(messages, [])
  assert.equal(conversations.length, 1)
  assert.equal(conversations[0].kind, 'group')
  assert.equal(conversations[0].title, '鱼群')
  assert.equal(conversations[0].messages[0].senderName, '小鱼')
  assert.equal(conversations[0].messages[0].mentionedMe, true)
  assert.equal(conversations[0].peerId, chatId)
  assert.equal(conversations[0].chatId, chatId)
  assert.deepEqual(conversations[0].messages.map((m) => [m.chatId, m.senderId, m.fromSelf]), [[chatId, '33', false], [chatId, '44', true]])
})

test('实号页面：自己的 uid 只在 conversation.member.uid（BigInt）里，也能读群', async () => {
  const { writer, page } = fixture({}, false, true)
  const { conversations } = await writer.readOwnerDm(page)
  assert.equal(conversations.length, 1)
  assert.equal(conversations[0].title, '鱼群')
  assert.equal(conversations[0].messages[0].mentionedMe, true)
  assert.deepEqual(conversations[0].messages.map((m) => [m.senderId, m.fromSelf]), [['33', false], ['44', true]])
})

test('跳过已读群，每轮最多打开三个未读群，各取最近二十条', async () => {
  const { writer, page, state, rows, row } = fixture()
  rows.push(row('201', 2), row('202', 2), row('203', 2))
  state.history = 25
  const { conversations } = await writer.readOwnerDm(page)
  assert.deepEqual(state.selected, [id, '201', '202'])
  assert.equal(conversations.length, 3)
  for (const conv of conversations) {
    assert.equal(conv.messages.length, 20)
    assert.equal(conv.messages[0].messageId, 'old7')
    assert.equal(conv.messages.at(-1).messageId, 'out')
  }
})

test('编辑器拿不到当前登录身份，不把群消息交给回复流程，也不输入或发送', async () => {
  const { writer, page, state } = fixture()
  state.self = ''
  assert.deepEqual(await writer.readOwnerDm(page), { messages: [] })
  assert.equal((await writer.sendDm(intent)).ok, false)
  assert.equal(state.text, '')
  assert.equal(state.sends, 0)
})

test('禁用抖音、禁用群、来源不符或冲突目标都不打开页面', async () => {
  for (const config of [{ douyin: false }, { douyinGroupChat: false }]) {
    const { writer, state } = fixture(config)
    assert.equal(writer.readOwnerDm.ready(), false)
    assert.equal((await writer.sendDm(intent)).ok, false)
    assert.equal(state.opens, 0)
  }
  const { writer, state } = fixture()
  for (const change of [{ origin: 'inbound' }, { target: { chatId: 'owner-sec-uid' } }, { target: { chatId, secUid: 'owner-sec-uid' } }, { target: { chatId: 'group:0:1:111:222' } }]) {
    assert.equal((await writer.sendDm({ ...intent, ...change })).ok, false)
  }
  assert.equal(state.opens, 0)
})

test('发送前复核群 ID，切群不按回车；同群收回执', async () => {
  const changed = fixture({}, true)
  assert.equal((await changed.writer.sendDm(intent)).ok, false)
  assert.equal(changed.state.sends, 0)
  const { writer, state } = fixture()
  assert.equal((await writer.sendDm(intent)).receipt.id, 'out')
  assert.equal(state.sends, 1)
})
