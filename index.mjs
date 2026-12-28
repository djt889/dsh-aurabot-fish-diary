import { Schema, h } from 'aurabot'
import { toolNames } from './lib/entry.mjs'
import { buildConfig, CONFIG_SECTIONS } from './lib/config/index.mjs'
import { createApp } from './lib/app.mjs'
export const name='鱼游记'
export const version='0.9.2'
// v1 自己 provide bilibili / platform-accounts / fish（见 lib/accounts 与 lib/service.mjs），
// 不再 inject 网上冲浪提供的服务；宿主或其它插件已提供时 lib/accounts 会让位。
export const inject=[]
export { toolNames }
export const usage=`大肥鱼用你的 B 站 / 抖音号刷视频、写「鱼游记」日记，你允许时还能替你点赞、评论、关注。\n\n### 第一次用三步\n1. 左边侧栏「鱼游记」→「账号管理」，扫码登录 B 站 / 抖音。\n2. 在下面「常用」页决定它能不能动你的号，要不要自己去刷视频。\n3. 在「B 站」「抖音」页勾选它能做哪些事。自己刷视频、转视频、回私信默认都关着。\n\n### 平时怎么跟大肥鱼说\n不用记口令，直接说话就行。\n\n**群里或私聊都能用**（群友请它动手要你点头）：\n- 「帮我看看这个视频 <链接>」\n- 「帮我给这个视频点个赞 <链接>」\n- 「编号 <编号> 办好了没」\n\n**只有你私聊能用**：\n- 「找几个 <关键词> 的视频」\n- 「看看待审」「批准编号 <编号>」\n- 「看看日记」\n\n### 出了问题看哪里\n- 侧栏「鱼游记」→「操作记录与故障诊断」，能看到它做过什么、哪里卡住。\n- 碰上验证码或被限制，它会停下并私聊告诉你，不会硬闯。\n- 平台没回音的事先去站内看一眼，别让它再做一遍。`
// 配置 schema 按领域拆分在 lib/<module>/schema.mjs，由 lib/config/index.mjs 聚合；
// 工作包只改自己模块的 schema 片段，不再编辑本文件或 index.mjs。
export const config=buildConfig(Schema)
export const configSections=CONFIG_SECTIONS
export function apply(ctx,config){
  const runtime=createApp({ctx,config:config||{},plain:text=>h.text(text)})
  runtime.start()
  return runtime
}
