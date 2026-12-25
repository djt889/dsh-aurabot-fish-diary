import { Schema, h } from 'aurabot'
import { toolNames } from './lib/entry.mjs'
import { buildConfig, CONFIG_SECTIONS } from './lib/config/index.mjs'
import { createApp } from './lib/app.mjs'
export const name='鱼游记'
export const version='0.4.0'
// v1 自己 provide bilibili / platform-accounts / fish（见 lib/accounts 与 lib/service.mjs），
// 不再 inject 网上冲浪提供的服务；宿主或其它插件已提供时 lib/accounts 会让位。
export const inject=[]
export { toolNames }
export const usage=`鱼游记让大肥鱼用你的 B 站 / 抖音号刷视频、写日记，也能替你点赞、评论、关注。第一次用：在左边侧栏「鱼游记」→「账号管理」扫码登录，再在下面「常用」里决定它能不能动你的号。会留痕迹的事默认全关。\n\n不用记口令，直接跟大肥鱼说话就行：\n• 群里或私聊：「帮我看看这个视频 <链接>」「帮我给这个视频点赞 / 评论 / 投币 / 关注 / 收藏 <链接>」「编号 <编号> 办好了没」。群友请它动手，都要你点头。\n• 只有你私聊能用：「找几个 <关键词> 的视频」「看看待审」「批准 / 拒绝编号 <编号>」「看看日记」「看看摘要」。\n• 平台回了「成功」才算做成。没收到回音的，去站内看一眼，别让它再做一遍，免得重复。\n• 碰上验证码、被限制、找不到按钮，它不会硬闯：在原来的聊天里说一声没做成，附上链接和本来想写的话，再私聊告诉你，你可以自己补上。`
// 配置 schema 按领域拆分在 lib/<module>/schema.mjs，由 lib/config/index.mjs 聚合；
// 工作包只改自己模块的 schema 片段，不再编辑本文件或 index.mjs。
export const config=buildConfig(Schema)
export const configSections=CONFIG_SECTIONS
export function apply(ctx,config){
  const runtime=createApp({ctx,config:config||{},plain:text=>h.text(text)})
  runtime.start()
  return runtime
}
