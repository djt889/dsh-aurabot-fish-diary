/**
 * 「批准并执行」共用流程（M1）：主人在 QQ 私聊工具和面板里的批准走同一条路。
 * jobs.approve(reviewer, id) → gateway.execute({approvalId, ...})；批准单推进终态由网关负责。
 * 不写文件、不碰网络；只由 lib/tools/index.mjs 与 lib/panel/index.mjs 调用。
 * 返回：{ ok, tone, code?, job, result?, message? }；tone='ok'|'fail' 供工具面套 ok()/fail()。
 */
import { FishError, ERROR_CODES } from '../core/errors.mjs'

export async function approveAndExecute(runtime, reviewer, id) {
  const jobs = runtime && runtime.jobs
  if (!jobs || typeof jobs.approve !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '审批服务尚未就绪。')
  const approved = await jobs.approve(reviewer, id)
  const job = approved && typeof approved === 'object' ? approved : { id: String(id ?? '') }
  // jobs.approve 只给脱敏视图；网关执行要用原文（exec），这里取内部视图，绝不外传。
  let execJob = job
  if (job && typeof jobs.getForExecution === 'function') {
    try {
      const full = await jobs.getForExecution(job.id)
      if (full && typeof full === 'object') execJob = full
    } catch { /* 取不到原文视图就按公开视图走，网关会做原文完整性校验并拒绝 */ }
  }
  const noteAttempt = async (attempt) => {
    try {
      if (typeof jobs.recordAttempt === 'function') await jobs.recordAttempt(job.id, attempt)
    } catch { /* 记录被挡原因失败不影响本次返回 */ }
  }
  const reasonOf = (res) => {
    const r = res && typeof res === 'object' ? res : {}
    const code = String(r.reason?.code ?? r.code ?? '').trim()
    const message = String(r.reason?.message ?? r.message ?? '').trim()
    return { code, message }
  }
  if (typeof runtime.gateway?.execute !== 'function') {
    // 已批准但发布通道还没接入：记下这次没执行，主人把通道接好后再批一次即可。
    await noteAttempt({ status: 'not_configured', reason: { code: 'NOT_CONFIGURED', message: '发布通道尚未接入' } })
    return {
      ok: false, tone: 'ok', code: 'NOT_CONFIGURED', job,
      executed: false, status: 'not_configured', reasonCode: 'NOT_CONFIGURED', reasonMessage: '发布通道尚未接入',
      message: `已批准，但发布通道尚未接入，暂未执行。申请编号：${job.id}`,
    }
  }
  let result
  try {
    result = await runtime.gateway.execute({
      approvalId: job.id,
      action: job.action,
      actor: execJob.actor,
      origin: execJob.origin,
      target: execJob.target,
      ...(execJob.payload !== undefined ? { payload: execJob.payload } : {}),
      ...(execJob.accountRef !== undefined ? { accountRef: execJob.accountRef } : {}),
      idempotencyKey: job.idempotencyKey,
    })
  } catch (error) {
    if (error?.code === 'NOT_IMPLEMENTED') {
      await noteAttempt({ status: 'not_configured', reason: { code: 'NOT_CONFIGURED', message: '发布通道尚未接入' } })
      return {
        ok: false, tone: 'ok', code: 'NOT_IMPLEMENTED', job,
        executed: false, status: 'not_configured', reasonCode: 'NOT_CONFIGURED', reasonMessage: '发布通道尚未接入',
        message: `已批准，但发布通道尚未接入，暂未执行。申请编号：${job.id}`,
      }
    }
    return {
      ok: false, tone: 'fail', code: 'UNKNOWN', job,
      executed: false, status: 'unknown', reasonCode: 'UNKNOWN', reasonMessage: '执行结果暂时无法确认',
      message: `已批准，但执行结果暂时无法确认，请查编号 ${job.id} 的进度，勿重复批准。`,
    }
  }
  // 网关把工单推进到终态；重新读一次，调用方（面板/工具）拿到的 state 才是最新状态。
  let latest = job
  try {
    const after = typeof jobs.get === 'function' ? await jobs.get(job.id) : null
    if (after && typeof after === 'object') latest = after
  } catch { /* 读不到就沿用批准后的快照 */ }
  const status = String(result && typeof result === 'object' && typeof result.status === 'string' ? result.status : '').trim()
  const executed = status === 'done'
  const { code, message } = reasonOf(result)
  // 网关把工单留在 approved（开关/临态/通道挡住，没执行）时记下一次未执行的原因：主人开闸后再批一次可重走网关。
  if (status !== 'done' && latest && latest.state === 'approved') await noteAttempt(result)
  return {
    ok: true, tone: 'ok', job: latest, result,
    executed, status,
    reasonCode: code, reasonMessage: message,
  }
}
