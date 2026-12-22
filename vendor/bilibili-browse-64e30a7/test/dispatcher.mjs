import assert from 'node:assert/strict'

export function dispatcher(ctx) {
  return {
    register(source) {
      this.source = source
    },
    async publish({ source, content, distribution }) {
      const bot = ctx.bots.get(source.botId, source.platform)
      assert.equal(bot.selfId, source.selfId)
      if (this.source) {
        const rows = await this.source.origins()
        const row = rows.find((r) => r.id === source.id && r.type === source.type)
        assert.ok(row)
        if (row.mode === 'one' && distribution.candidates[0] !== row.binding)
          return { ok: true, receipts: [] }
      }
      const result = await (source.type === 'private'
        ? bot.sendPrivateMessage(source.id, content)
        : bot.sendMessage(source.id, content))
      const ids = [result].flat().map((v) => v.message_id ?? v.id ?? v)
      return { ok: true, receipts: [{ target: source, ids }] }
    },
  }
}
