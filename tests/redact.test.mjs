/** 唯一脱敏实现 lib/notify/redact.mjs 的表驱动测试（M7）：应掩、不应掩、幂等与跨模块复用。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { redactText, redactIdText, isSensitiveKey, isIdFieldKey, deepRedact, REDACT_MASK, registerSecretValue, clearSecretValues } from '../lib/notify/redact.mjs'
import { redact as auditRedact, MASK as AUDIT_MASK } from '../lib/audit/index.mjs'
import { redactText as panelRedact } from '../lib/panel/state.mjs'
import { redactDb } from '../lib/store/index.mjs'

test('redactText 应掩表（≥15 类）：cookie/JSON/全角/URL 编码/跨行残留/签名参数/裸长随机串/凭据', () => {
  const shouldMask = [
    ['内联 cookie=', 'cookie=cookieValue42; next=1', ['cookieValue42']],
    ['Cookie 头（分号多值）', 'Cookie: cookieHeader42; alsoSecret42', ['cookieHeader42', 'alsoSecret42']],
    ['Set-Cookie 头', 'Set-Cookie: sessionid=setCookie42; Path=/; HttpOnly', ['setCookie42']],
    ['JSON 双引号键', '{"sessdata":"jsonSess42","note":"保留"}', ['jsonSess42']],
    ['JSON 单引号键', "{'access_token': 'jsonSingle42', 'note': 'keep'}", ['jsonSingle42']],
    ['JSON 带空格与混合大小写', '{ "msToken" : "jsonMsToken42" }', ['jsonMsToken42']],
    ['URL 编码 SESSDATA%3D', 'cb: SESSDATA%3DurlEncoded42%3Bfoo&next=1', ['urlEncoded42']],
    ['URL 编码小写 %3d', 'csrf%3durlCsrf42&x=1', ['urlCsrf42']],
    ['全角冒号', 'SESSDATA：fullWidthColon42，后面中文保留', ['fullWidthColon42']],
    ['全角等号', 'access_key＝fullWidthEq42 后面中文', ['fullWidthEq42']],
    ['Cookie 头折叠跨行', 'Cookie: a=1\n  b=foldedSecret42\n普通中文', ['foldedSecret42']],
    // fix10：Cookie 头只掩到行尾，不再把下一行（可能是 Host: 等头）当续行吞掉；见「fix10 吞文」用例。
    ['Cookie 头跨行键值', 'Cookie: a=1\nbili_jct=lineCookie42; next=1', ['lineCookie42']],
    ['Authorization Bearer', 'Authorization: Bearer authBearer42', ['authBearer42']],
    ['Authorization Basic', 'Authorization: Basic dXNlcjpwYXNzNDI=', ['dXNlcjpwYXNzNDI=']],
    ['Authorization= 等号式', 'authorization=authEq42; next=1', ['authEq42']],
    ['独立 Bearer', '请求头里带 Bearer bearerAlone42 和正文', ['bearerAlone42']],
    ['sk- 密钥', 'key is sk-projSecret42abc', ['sk-projSecret42abc']],
    ['JWT 三段式', 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDUifQ.signaturePart42', ['eyJhbGciOiJIUzI1NiJ9', 'signaturePart42']],
    ['长 hex 疑似凭据（敏感键名上下文）', 'trace ticket=0123456789abcdef0123456789abcdef end', ['0123456789abcdef0123456789abcdef']],
    ['长 base64 带填充（敏感键名上下文）', 'blob ticket=A0bcde12fGhijklmnopqrstuvwxyz01234567== end', ['A0bcde12fGhijklmnopqrstuvwxyz01234567']],
    ['裸长随机串 ≥40 位混合（敏感键名上下文）', 'raw ticket=xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876 end', ['xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876']],
    ['QQ 号（QQ 空格）', 'QQ 10001', ['10001']],
    ['QQ 号（QQ群）', 'QQ群 2000000001', ['2000000001']],
    ['QQ 号（QQ:）', 'QQ:10001', ['10001']],
    ['QQ 号（扣扣全角冒号）', '扣扣：10001', ['10001']],
    ['QQ 号（qq号）', 'qq号 10001 加我', ['10001']],
    ['Windows 盘符路径含敏感段', '路径 C:\\Users\\Alice\\secret\\x.json 结束', ['Alice', 'x.json']],
    ['UNC 路径含敏感段', '路径 \\\\server\\share\\token\\a.txt 结束', ['server', 'share']],
    ['POSIX 路径含敏感段', '路径 /home/user/token/abc.txt 是文件', ['abc.txt']],
    ['POSIX 路径含软键段', '路径 /Users/alice/cookie 与 /root/.ssh/token/id', ['/Users/alice/cookie']],
    ['URL ?sign=', 'https://example.com/watch?sign=signSecret42&page=2', ['signSecret42']],
    ['URL &w_rid=', 'https://example.com/api?w_rid=ridSecret42&v=1', ['ridSecret42']],
    ['URL access_key=', 'https://example.com/api?access_key=accessSecret42', ['accessSecret42']],
    ['msToken / ttwid 键值', 'msToken=msSecret42; ttwid=ttwSecret42', ['msSecret42', 'ttwSecret42']],
    ['csrf 键值', 'csrf=csrfSecret42; csrf=csrfAgain42', ['csrfSecret42', 'csrfAgain42']],
    ['sessionid / sessionid_ss', 'sessionid=sessSecret42; sessionid_ss=sessSs42', ['sessSecret42', 'sessSs42']],
    ['URL userinfo', 'https://alice:userinfoPass42@example.com/video', ['userinfoPass42']],
    ['邮箱', 'mail to a.b+c@example.com ok', ['a.b+c@example.com']],
    ['手机号（带 +86）', 'call +86 13900001111 now', ['13900001111']],
    ['键值组合（默认话术场景）', 'SESSDATA=sessKey42; csrf=csrfKey42; token=tokKey42; secret=secKey42; passwd=pwdKey42', ['sessKey42', 'csrfKey42', 'tokKey42', 'secKey42', 'pwdKey42']],
  ]
  assert.ok(shouldMask.length >= 15)
  for (const [name, input, secrets] of shouldMask) {
    const out = redactText(input)
    assert.ok(out.includes(REDACT_MASK), `${name}：输出应含掩码`)
    for (const secret of secrets) assert.equal(out.includes(secret), false, `${name}：不得残留 ${secret}`)
    assert.equal(redactText(out), out, `${name}：重复脱敏应幂等`)
  }
})

test('redactText 不应掩表（≥15 类）：正常中文、B 站 BV/av、普通链接、短数字与普通英文不被误伤', () => {
  const shouldKeep = [
    ['正常中文', '今天天气很好，我们去看视频吧。'],
    ['中文标点与感叹', '真好看！谁懂啊？收藏了～'],
    ['B 站 BV 号', '视频 BV1xx411c7mD 时长 03:21'],
    ['B 站 av 号', 'av170001 老视频也很好看'],
    ['普通 B 站链接', 'https://www.bilibili.com/video/BV1xx411c7mD?p=1&t=12'],
    ['抖音普通链接', 'https://www.douyin.com/video/7300000000000000001'],
    ['普通链接带 query', 'https://example.com/watch?v=abc123&list=PL1234567890'],
    ['B 站真实式链接带 vd_source=32hex', 'https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.1007&vd_source=0123456789abcdef0123456789abcdef'],
    ['普通 32 位 hex 不在敏感键名上下文', 'trace 0123456789abcdef0123456789abcdef end'],
    ['普通 base64 不在敏感键名上下文', 'blob A0bcde12fGhijklmnopqrstuvwxyz01234567== end'],
    ['普通长随机串不在敏感键名上下文', 'raw xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876xyzw9876 end'],
    ['无上下文的 5-11 位数字', '房间号 10001 和 2000000001'],
    ['普通相对路径', 'videos/2026/深海/第3集.mp4 是视频目录'],
    ['普通相对路径（./ 开头）', './notes/readme.txt 待整理'],
    ['英文单词 sign 非 URL 参数', 'please sign the form before Friday'],
    ['非 URL 上下文 sign=', 'sign=ok 是表单里的普通字段'],
    ['中文里提到 Cookie 但不带值', 'Cookie 是饼干的意思，这里没有秘密。'],
    ['中文里提到 token 但不带值', '请检查 token 字段是否为空'],
    ['中文里提到密码写法', '密码写 passwd 也没关系，这里没有冒号等号'],
    ['短数字', '订单号 123456789 和数量 10086'],
    ['长数字串（不是手机号边界）', '流水号 20261219000123456789 已登记'],
    ['日期与期数', '视频标题：2026 年 12 月 19 日 第 03 期'],
    ['版本号', 'version 1.2.3 build 20261219'],
    ['短字母数字 ID（<40）', 'trace id xyzw9876xyzw9876xyzw9876xyzw9876'],
    ['纯数字长串', '订单编号 7300000000000000001'],
    ['普通英文短句', 'the quick brown fox jumps over the lazy dog'],
    ['sk- 普通词', 'sk-learn 是 Python 的机器学习库'],
    ['中文长段落', '这是一段很长的中文正文。它包含标点、数字 2026 和英文 video，但没有凭据。'],
  ]
  assert.ok(shouldKeep.length >= 15)
  for (const [name, input] of shouldKeep) {
    assert.equal(redactText(input), input, `${name}：不应被误伤`)
  }
})

test('redactText 已知 owner/selfId 参数：原样出现即掩，不误伤无关数字；isSensitiveKey 复用', () => {
  assert.equal(redactText('找 owner-qq-10001 和 20002', { ownerId: 'owner-qq-10001', selfId: '20002' }), '找 *** 和 ***')
  assert.equal(redactText('QQ 10001', { ownerId: '10001' }), 'QQ ***')
  assert.equal(redactText('无关的 12345', { ownerId: '10001' }), '无关的 12345')
  assert.equal(redactText('订单号 123456789', 'owner-qq-10001'), '订单号 123456789')
  assert.equal(redactText('再跑一次 owner-qq-10001', { known: ['owner-qq-10001'] }), '再跑一次 ***')
  for (const k of ['Cookie', 'Authorization', 'ticket', 'jct', 'sign', 'sessdata', 'phone', 'email', '私信']) {
    assert.equal(isSensitiveKey(k), true, k + ' 应视为敏感键名')
  }
  for (const k of ['author', 'site', 'state', 'target', 'actor', 'requestId', 'message', 'durationMs']) {
    assert.equal(isSensitiveKey(k), false, k + ' 不应视为敏感键名')
  }
})

test('唯一实现：audit / panel 复用 lib/notify/redact.mjs，掩码统一为 ***', () => {
  assert.equal(REDACT_MASK, '***')
  assert.equal(AUDIT_MASK, REDACT_MASK)
  assert.equal(auditRedact('SESSDATA=singleton42'), 'SESSDATA=***')
  assert.equal(auditRedact('{"sessdata":"singletonJson42"}'), '{"sessdata":"***"}')
  assert.equal(panelRedact('Authorization: Bearer panelSecret42'), 'Authorization: ***')
  assert.equal(panelRedact('SESSDATA：singletonFull42'), 'SESSDATA=***')
  assert.equal(panelRedact('电话 13812345678').includes('***'), true)
  assert.equal(panelRedact('电话 13812345678').includes('13812345678'), false)
  // panel 仍保留长度上限与截断符号。
  const long = panelRedact('a'.repeat(400), 20)
  assert.equal(long.length, 20)
  assert.equal(long.endsWith('…'), true)
})

test('N4 键名按词判断：design/keyword/signal/monkey 等不误掩，凭据键仍掩', () => {
  for (const key of ['design', 'keyword', 'signal', 'monkey', 'scopeKey', 'robotKey', 'idempotencyKey']) {
    assert.equal(isSensitiveKey(key), false, key + ' 不应视为敏感键名')
  }
  for (const key of ['key', 'api_key', 'apiKey', 'access_key', 'accessKey', 'secret_key', 'sign', 'signature', 'csrf', 'bili_jct', 'SESSDATA', 'token']) {
    assert.equal(isSensitiveKey(key), true, key + ' 应仍视为敏感键名')
  }
  for (const text of [
    'design=modern-minimalist-typography-2026',
    'keyword=' + 'a'.repeat(32),
    'signal=' + 'b'.repeat(32),
    'monkey=' + 'c'.repeat(32),
    'scopeKey=' + 'd'.repeat(32),
    'robotKey=' + 'e'.repeat(32),
    'idempotencyKey=' + 'f'.repeat(32),
  ]) {
    assert.equal(redactText(text), text, text + ' 不应被掩')
  }
  assert.equal(
    redactText('https://example.com/page?design=modern-minimalist-typography-2026'),
    'https://example.com/page?design=modern-minimalist-typography-2026',
  )
  for (const text of ['api_key=' + 'a'.repeat(32), 'apiKey=' + 'b'.repeat(32), 'sign=' + 'c'.repeat(32), 'token=' + 'd'.repeat(32)]) {
    assert.equal(redactText(text).includes('*'.repeat(3)), true, text + ' 应被掩')
  }
})

// verify4 R7 / R14：sid、DedeUserID 系列、未加引号 JSON 键的短值必须掩；tokenizer/secretary/sessions 等不得误掩。
test('R7 补掩：sid / DedeUserID__ckMd5 / 未加引号 JSON 键短值', () => {
  const hex = 'c'.repeat(32)
  const shouldMask = [
    ['sid=… 键值', `sid=${hex}`, [hex]],
    ['sid:%3D URL 编码', `SESSDATA%3D${hex}`, [hex]],
    ['sid%3D 小写', `sid%3d${hex}&page=2`, [hex]],
    ['sid 作 JSON 引号键', `{"sid":"${hex}","note":"保留"}`, [hex]],
    ['sid 作查询参数', `https://example.com/watch?sid=${hex}&page=2`, [hex]],
    ['cookie 片段 sid=…（无 Cookie 头）', `sid=${hex}; buvid3=${hex}`, [hex]],
    ['DedeUserID__ckMd5 作对象键', `{"DedeUserID__ckMd5":"${hex}"}`, [hex]],
    ['DedeUserID 键值', `DedeUserID=${hex}`, [hex]],
    ['未加引号 JSON key + 引号值（8 位）', '{token:"tok8char"}', ['tok8char']],
    ['未加引号 JSON key + 裸值（3 位）', '{token: abc}', ['abc']],
    ['未加引号 JSON key + 单引号值', "{sid:'short42'}", ['short42']],
    ['DedeUserID__ckMd5 文本形态', `cookie里 DedeUserID__ckMd5=${hex} 结束`, [hex]],
  ]
  for (const [name, input, secrets] of shouldMask) {
    const out = redactText(input)
    assert.ok(out.includes(REDACT_MASK), name + '：输出应含掩码')
    for (const secret of secrets) assert.equal(out.includes(secret), false, name + '：不得残留 ' + secret)
    assert.equal(redactText(out), out, name + '：重复脱敏应幂等')
  }
  for (const key of ['sid', 'DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'buvid3']) {
    assert.equal(isSensitiveKey(key), true, key + ' 应视为敏感键名')
  }
})

test('R14 修正：tokenizer / secretary / sessions 等词不再被当凭据误掩', () => {
  const kept = [
    'tokenizer=bert-base-chinese',
    'secretary=小王',
    'sessions=3',
    'design=modern-minimalist-typography-2026',
    'keyword=猫猫视频',
    'signal=' + 'a'.repeat(32),
    'spm_id_from=333.1007',
    'vd_source=' + 'b'.repeat(32),
    'BV1xx411c7mD',
    'av170001',
    'at=1720000000123',
    'price=19.9',
    'consider=abc',
    'inside=abc',
    '正常的中文一句话，没有任何凭据',
  ]
  for (const text of kept) {
    assert.equal(redactText(text), text, text + ' 不应被掩')
  }
  for (const key of ['tokenizer', 'secretary', 'sessions', 'design', 'keyword', 'signal', 'spm_id_from', 'vd_source']) {
    assert.equal(isSensitiveKey(key), false, key + ' 不应视为敏感键名')
  }
})

test('B2 表驱动回归（≥40 条）：头部引号值/多段 cookie 与前导普通键后的敏感键值都不漏掩', () => {
  const V = (n) => 'zzsecret' + n + 'abcdefghijklmnopqrstuvwxyz0123456789'
  const shouldMask = [
    ['Cookie: sessCookieHeader="' + V(1) + '"; jctCookieHeader=' + V(2) + '; HttpOnly', [V(1), V(2)]],
    ['Set-Cookie: a="' + V(3) + '"; b=' + V(4) + '; Path=/; HttpOnly', [V(3), V(4)]],
    ['Authorization: Bearer "' + V(5) + '"', [V(5)]],
    ["Authorization: Bearer '" + V(6) + "'", [V(6)]],
    ['note: sid: ' + V(7), [V(7)]],
    ['a: token: ' + V(8) + '; b: token: ' + V(9), [V(8), V(9)]],
    ['前导文本 prefix: access_token: ' + V(10), [V(10)]],
    ['说明：refresh_token：' + V(11), [V(11)]],
    ['文本 x-csrf-token: ' + V(12), [V(12)]],
    ['context api_key = ' + V(13), [V(13)]],
    ['whatever SESSDATA: ' + V(14), [V(14)]],
    ['Cookie: ' + V(15) + '; ' + V(16), [V(15), V(16)]],
    ['cookie=' + V(17), [V(17)]],
    ['cookie="' + V(18) + '"; next=2', [V(18)]],
    ['{"token":"' + V(19) + '"}', [V(19)]],
    ["{'sessdata':'" + V(20) + "'}", [V(20)]],
    ['SESSDATA%3D' + V(21) + '&next=1', [V(21)]],
    ['x-csrf-token%3D' + V(22), [V(22)]],
    ['"sid":"' + V(23) + '"', [V(23)]],
    ['sid = ' + V(24), [V(24)]],
    ['Authorization: ' + V(25), [V(25)]],
    ['Authorization:Bearer"' + V(26) + '"', [V(26)]],
    ['DedeUserID__ckMd5: ' + V(27), [V(27)]],
    ['Cookie:' + V(28), [V(28)]],
    ['msToken: ' + V(29), [V(29)]],
    ['ttwid: ' + V(30), [V(30)]],
    ['sessionid: ' + V(31), [V(31)]],
    ['xx Cookie: ' + V(32) + '; DedeUserID=' + V(33) + ' yy', [V(32), V(33)]],
    ['token:\t' + V(34), [V(34)]],
    ['note: a: sid: ' + V(35) + '; b: token: ' + V(36), [V(35), V(36)]],
    ['access_token="' + V(37) + '"', [V(37)]],
    ["refresh_token='" + V(38) + "'", [V(38)]],
  ]
  for (const [text, secrets] of shouldMask) {
    const out = redactText(text)
    for (const secret of secrets) assert.ok(!out.includes(secret), `应掩未掩：${text} => ${out}`)
    assert.ok(out.includes(REDACT_MASK), `没有掩码：${text} => ${out}`)
    assert.equal(redactText(out), out, '重复脱敏应幂等：' + out)
  }
  const shouldKeep = [
    'secretary=小王',
    'sessions=3',
    'design=modern-minimalist-typography-2026',
    'keyword=猫猫视频',
    'signal=green',
    'spm_id_from=333.1007',
    'vd_source=' + 'f'.repeat(32),
    'https://www.bilibili.com/video/BV1xx411c7mD',
    'av170001',
    'at=1720000000123',
    '价格 19.9 元',
    '今天的风很大，记得带伞',
    'https://example.com/path?page=2&limit=10',
    'please sign the form before Friday',
    'consider=yes',
    'inside=ok',
    'idempotencyKey=abc',
    'robotKey=abc',
    'scopeKey=' + 'd'.repeat(32),
    'max_tokens=2048',
    'sign=ok 是表单里的普通字段',
  ]
  for (const text of shouldKeep) assert.equal(redactText(text), text, text + ' 不应被掩')
  assert.ok(shouldMask.length + shouldKeep.length >= 40)
})


test('B2 模糊测试（固定种子、离线）：随机前缀/分隔符/引号/大小写反复拼接，敏感值不出现在输出', () => {
  let seed = 0x5eed1234
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  const keys = [
    'SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid', 'access_token',
    'refresh_token', 'x-csrf-token', 'api_key', 'token', 'sessionid', 'csrf', 'msToken', 'ttwid',
  ]
  const seps = [':', ': ', ':\t', '=', ' = ', '：', '＝', '=\t', ' =', '= ', '\t', '::', '：:']
  const prefixes = ['', 'note: ', 'a: ', '日志 ', 'other: ', '说明 - ', 'x\t']
  const quotes = ['', '"', "'"]
  const suffixes = ['', ';', ',', '; next=1', ', page=2', ' 后面是中文说明']
  let checked = 0
  for (let i = 0; i < 200; i += 1) {
    const key = pick(keys)
    const value = 'fz' + i.toString(36) + Math.floor(rnd() * 1e6).toString(36) + 'zz'
    const form = Math.floor(rnd() * 9)
    const q = pick(quotes)
    let text
    if (form === 0) text = pick(prefixes) + key + pick(seps) + q + value + q + pick(suffixes)
    else if (form === 1) text = pick(prefixes) + key + '%3D' + value + pick(suffixes)
    else if (form === 2) text = 'Cookie: ' + key + '=' + q + value + q + '; next=1'
    else if (form === 3) text = 'Authorization: Bearer ' + q + value + q
    else if (form === 4) text = pick(prefixes) + 'other' + pick(seps) + key + pick(seps) + value
    else if (form === 5) text = pick(prefixes) + key + pick(seps) + '[' + q + value + q + ', ' + q + value + 'x' + q + ']'
    else if (form === 6) text = '<input name="' + key + '" value="' + value + '">'
    else if (form === 7) text = '<textarea id="' + key + '">' + value + '</textarea>'
    else text = pick(prefixes) + key + pick([':', '：', '=', ' ', '\t']) + '“' + value + '”'
    const out = redactText(text)
    assert.ok(!out.includes(value), `模糊样本泄露 ${key}：${text} => ${out}`)
    assert.equal(redactText(out), out, '脱敏应幂等：' + out)
    checked += 1
  }
  assert.equal(checked, 200)
})

test('fix9 V8-2 模糊（ID 同义中文键/引号/HTML/流式数组/新分隔符）：随机组合不泄露且幂等', () => {
  let seed = 0x9f1e9a42
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  const keys = ['token', 'secret', 'authorization', 'sid', 'api_key', 'sessdata', 'cookie', 'sessionid']
  const cnKeys = ['密钥', '秘钥', '密码', '口令', '凭据', '令牌', '验证码', '授权码']
  const seps = [':', ': ', '=', ' = ', '：', '＝', '::', '：:', '\t', ' \t ', ':\t']
  const qs = ['"', "'", '“', '”', '‘', '’']
  let checked = 0
  for (let i = 0; i < 120; i += 1) {
    const key = pick(keys)
    const value = 'fq' + i.toString(36) + Math.floor(rnd() * 1e6).toString(36) + 'Zz'
    const sep = pick(seps)
    const form = Math.floor(rnd() * 8)
    let text
    if (form === 0) text = key + sep + '[' + pick(qs) + value + pick(qs) + ', ' + pick(qs) + 'other' + value + pick(qs) + ']'
    else if (form === 1) text = '<input name="' + key + '" value="' + value + '">'
    else if (form === 2) text = '<input value=\'' + value + '\' id=\'' + key + '\'>'
    else if (form === 3) text = '<textarea name="' + key + '">' + value + '</textarea>'
    else if (form === 4) text = pick(cnKeys) + pick(['是', '为', '：', '：:', '::', '=', '＝', ' ', '\t']) + value
    else if (form === 5) text = pick(['“', "'", '"', '‘']) + key + pick(['”', "'", '"', '’']) + pick(['：', '：:', '::']) + '“' + value + '”'
    else if (form === 6) {
      const pair = pick([['“', '”'], ['"', '"'], ["'", "'"], ['‘', '’']])
      text = key + pair[0] + value + pair[1]
    }
    else text = '说明 ' + key + ' “' + value + '” 结尾'
    const out = redactText(text)
    assert.ok(out.includes(REDACT_MASK), `应产生掩码（form ${form}）：${text} => ${out}`)
    assert.ok(!out.includes(value), `泄露（form ${form}）：${text} => ${out}`)
    assert.equal(redactText(out), out, '脱敏应幂等：' + out)
    checked += 1
  }
  assert.equal(checked, 120)
})

test('fix7 九种漏掩形态表驱动：数组参数/多重编码/反引号/花括号/中文引号/转义 JSON/混合大小写', () => {
  const V = (n) => 'zzleak' + n + 'Abc42'
  const cases = [
    ['1 数组参数 token[]=', 'https://api.example.com/x?token[]=' + V(1) + '&mid=1', 'https://api.example.com/x?token[]=***&mid=1'],
    ['1b 数组参数 token[0]=', 'token[0]=' + V(2) + '&x=1', 'token[0]=***&x=1'],
    ['2 数组参数百分号编码 token%5B%5D=', 'https://api.example.com/x?token%5B%5D=' + V(3) + '&mid=1', 'https://api.example.com/x?token%5B%5D=***&mid=1'],
    ['3 SESSDATA 双重编码 %253D', 'SESSDATA%253D' + V(4), 'SESSDATA%253D***'],
    ['4 SESSDATA 三重编码 %25253D', 'SESSDATA%25253D' + V(5), 'SESSDATA%25253D***'],
    ['5 反引号值', 'token=`' + V(6) + '`', 'token=***'],
    ['6 花括号值', 'token={' + V(7) + '}', 'token=***'],
    ['7 Cookie 头中文引号', 'Cookie: “' + V(8) + '”', 'Cookie: “***”'],
    ['7b Authorization 中文引号', 'Authorization: “‘' + V(9) + '’”', 'Authorization: “***”'],
    ['8 JSON 转义串内嵌 cookie', '{"note":"{\\"cookie\\":\\"' + V(10) + '\\"}"}', '{"note":"{\\"cookie\\":\\"***\\"}"}'],
    ['8b JSON 转义串内嵌 token', '{"outer":"{\\"token\\":\\"' + V(11) + '\\",\\"keep\\":1}"}', '{"outer":"{\\"token\\":\\"***\\",\\"keep\\":1}"}'],
    ['9 混合大小写 SeSsDaTa', 'SeSsDaTa=' + V(12), 'SeSsDaTa=***'],
    ['9b 混合大小写 DeDeUsErId', 'DeDeUsErId=' + V(13), 'DeDeUsErId=***'],
  ]
  for (const [name, input, expected] of cases) {
    const out = redactText(input)
    assert.equal(out.includes('zzleak'), false, `${name}：泄露原文 => ${out}`)
    assert.equal(out, expected, name)
    assert.equal(redactText(out), out, `${name}：幂等`)
  }
  // 键名判定同步：数组/混合大小写/编码括号都按原键识别，普通词不误伤。
  for (const key of ['token[]', 'token[0]', 'token%5B%5D', 'SeSsDaTa', 'sEsSdAtA', 'sessdata', 'token[999]']) {
    assert.equal(isSensitiveKey(key), true, key + ' 应判为敏感键')
  }
  for (const key of ['tokens', 'tokenizer', 'sessions', 'max_tokens', 'secretary', 'design', 'keyword', 'signal']) {
    assert.equal(isSensitiveKey(key), false, key + ' 不应误判')
  }
  // 反引号/花括号/中文引号只在敏感键后掩值；普通文本里的同样符号保持原样。
  for (const text of ['说明 `code` 和 {json} 与 “中文引号” 原样保留', 'https://example.com/watch?v=abc&p[]=1']) {
    assert.equal(redactText(text), text, text + ' 不应被掩')
  }
})

test('fix7 模糊测试（固定种子）：数组后缀/多重编码/反引号/花括号/中文引号/转义 JSON/混合大小写反复组合不泄露', () => {
  let seed = 0x7f17c0de
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)]
  const keys = ['SESSDATA', 'bili_jct', 'DedeUserID', 'sid', 'access_token', 'refresh_token', 'x-csrf-token', 'api_key', 'token', 'sessionid', 'csrf', 'msToken', 'ttwid']
  const prefixes = ['', 'note: ', 'a: ', '日志 ', '说明 - ', 'other: ']
  const suffixes = ['', ';', '&next=1', ' 后面是中文说明', '&page=2']
  const mixCase = (s) => [...s].map((ch, i) => (rnd() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
  let checked = 0
  for (let i = 0; i < 300; i += 1) {
    const key = pick(keys)
    const value = 'fz' + i.toString(36) + Math.floor(rnd() * 1e6).toString(36) + 'Zz'
    const form = Math.floor(rnd() * 8)
    let text
    if (form === 0) text = 'https://api.example.com/x?' + key + '[]=' + value + '&mid=1'
    else if (form === 1) text = 'https://api.example.com/x?' + key + '%5B%5D=' + value + '&mid=1'
    else if (form === 2) text = pick(prefixes) + key + pick(['%3D', '%253D', '%25253D']) + value + pick(suffixes)
    else if (form === 3) text = pick(prefixes) + key + '=`' + value + '`' + pick(suffixes)
    else if (form === 4) text = pick(prefixes) + key + '={' + value + '}' + pick(suffixes)
    else if (form === 5) text = pick(['Cookie: ', 'Set-Cookie: ']) + pick(['“', '‘']) + key + '=' + value + pick(['”', '’']) + '; Path=/'
    else if (form === 6) text = '{"note":"{\\"' + key.toLowerCase() + '\\":\\"' + value + '\\"}"' + pick(['', ',"ok":1']) + '}'
    else text = pick(prefixes) + mixCase(key) + '=' + value + pick(suffixes)
    const out = redactText(text)
    assert.ok(!out.includes(value), `模糊样本泄露 ${key}（form ${form}）：${text} => ${out}`)
    assert.equal(redactText(out), out, '脱敏应幂等：' + out)
    checked += 1
  }
  // 额外：带混合大小写的数组参数键
  for (let i = 0; i < 20; i += 1) {
    const value = 'fzmix' + i + 'Qq'
    const text = 'https://api.example.com/x?' + mixCase('SESSDATA') + '[]=' + value + '&p=1'
    const out = redactText(text)
    assert.ok(!out.includes(value), `混合大小写数组键泄露：${text} => ${out}`)
    assert.equal(redactText(out), out)
    checked += 1
  }
  assert.equal(checked, 320)
})

test('deepRedact：任意深度/字段名，字符串过 redactText，敏感键整值掩码；不改原对象且幂等', () => {
  const input = {
    title: '标题 token=' + 'tokValue42' + ' 和 13800138000',
    video: { url: 'https://www.bilibili.com/video/BV1aa411c7mA?token[]=tokArray42&p=1', author: 'UP 主' },
    nested: { list: [{ cookie: 'cookieValue42', note: 'normal' }, '文本 Bearer bearerAlone42 结尾'] },
    SeSsDaTa: 'mixedCase42',
    apiKey: 'apiKey42',
    raw: '{"note":"{\\"cookie\\":\\"jsonEsc42\\"}"}',
    count: 3,
    ok: true,
    nil: null,
  }
  const snapshot = JSON.stringify(input)
  const out = deepRedact(input)
  assert.equal(JSON.stringify(input), snapshot, '不修改入参')
  for (const secret of ['tokValue42', 'tokArray42', 'cookieValue42', 'mixedCase42', 'apiKey42', 'jsonEsc42', 'bearerAlone42']) {
    assert.equal(JSON.stringify(out).includes(secret), false, '不得残留 ' + secret)
  }
  assert.equal(out.nested.list[0].cookie, '***')
  assert.equal(out.nested.list[0].note, 'normal')
  assert.equal(out.SeSsDaTa, '***')
  assert.equal(out.apiKey, '***')
  assert.equal(out.count, 3)
  assert.equal(out.ok, true)
  assert.equal(out.nil, null)
  assert.equal(out.title.includes('13800138000'), false)
  assert.deepEqual(out.video, { url: 'https://www.bilibili.com/video/BV1aa411c7mA?token[]=***&p=1', author: 'UP 主' })
  assert.deepEqual(deepRedact(out), out, '幂等')
})

// fix8 N-5：本轮 verify7 新挖出的十类漏掩变体回归，同时守住不误伤。
test('fix8 N-5 十类变体：Cookie& / 编码重定向 / JSON 键括号 / YAML 块 / JSON 数组 / 括号值 / 空格长值 / 手机号分隔 / X-Auth', () => {
  const V = (n) => `zzf8leak${n}Abc42`
  const enc = (s) => encodeURIComponent(s)
  const cases = [
    ['Cookie 头 & 分段', `Cookie: a=1&x=${V(1)}&bili_jct%3D${V(2)}`, [V(1), V(2)]],
    ['JSON 引号键 []', `{"token[]":"${V(3)}","note":"keep"}`, [V(3)]],
    ['JSON 引号键 [0]', `{"token[0]":"${V(4)}"}`, [V(4)]],
    ['JSON 未引号键 []', `{ token[]: "${V(5)}" }`, [V(5)]],
    ['JSON %5B%5D 键', `{"token%5B%5D":"${V(6)}"}`, [V(6)]],
    ['JSON %255B%255D 键', `{"token%255B%255D":"${V(7)}"}`, [V(7)]],
    ['JSON 数组值逐元素', `{"token":["${V(8)}","${V(9)}"],"keep":1}`, [V(8), V(9)]],
    ['YAML 竖线条块', `token: |\n  ${V(10)}\n  second ${V(11)}\nnote: keep`, [V(10), V(11)]],
    ['YAML 折线条块', `api_key: >-\n  ${V(12)}\n  more\nother: ok`, [V(12)]],
    ['YAML 缩进换行值', `authorization: Bearer\n    ${V(13)}\nnext: keep`, [V(13)]],
    ['圆括号值', `token=(${V(14)})`, [V(14)]],
    ['方括号值', `token=[${V(15)}]`, [V(15)]],
    ['全角方括号值', `token=【${V(16)}】`, [V(16)]],
    ['空格后长混合值', `token ${V(17)}AAA111222333`, [V(17), 'AAA111222333']],
    ['手机号连字符', '联系 139-0013-9001 即可', ['139-0013-9001', '0013']],
    ['手机号空格', '联系 139 0013 9001 即可', ['139 0013 9001']],
    ['X-Auth 键头', `X-Auth: ${V(18)}`, [V(18)]],
    ['redirect 编码值', `https://x.example/go?redirect=${enc(`https://b.example/p?token=${V(19)}`)}`, [V(19)]],
    ['url 编码值', `https://x.example/go?url=${enc(`https://b.example/p?cookie=${V(20)}`)}`, [V(20)]],
    ['next 编码值', `https://x.example/go?next=${enc(`https://b.example/p?token=${V(21)}`)}`, [V(21)]],
    ['to 编码值', `https://x.example/go?to=${enc(`https://b.example/p?token=${V(22)}`)}`, [V(22)]],
    ['u 编码值', `https://x.example/go?u=${enc(`https://b.example/p?token=${V(23)}`)}`, [V(23)]],
    ['redirect 双重编码值', `https://x.example/go?redirect=${enc(enc(`https://b.example/p?token=${V(24)}`))}`, [V(24)]],
  ]
  for (const [name, input, secrets] of cases) {
    const out = redactText(input)
    assert.ok(out.includes(REDACT_MASK), `${name}：输出应含掩码 => ${out}`)
    for (const secret of secrets) assert.equal(out.includes(secret), false, `${name}：不得残留 ${secret} => ${out}`)
    assert.equal(redactText(out), out, `${name}：重复脱敏应幂等 => ${out}`)
  }
  // 括号值：只在敏感键上下文取值；普通中文括号与普通数组参数保留。
  for (const text of ['说明 token 写法 ($value) 与 [项] 与 【注】', 'https://example.com/watch?v=abc&p[]=1&list[0]=2']) {
    assert.equal(redactText(text), text, text + ' 不应被误伤')
  }
  // 空格长值：短词、纯数字、纯字母、中文不动。
  for (const text of ['token 说明 sign: ok 编号 12345 价格 19.9 时间 12:30 123456789', 'token abcdefghijklmnopqrstuvw 是词', 'token 123456789012345678']) {
    assert.equal(redactText(text), text, text + ' 不应被误伤')
  }
  // redirect 字段里的普通链接（解码后无凭据）不应整值掩。
  const plainRedirect = `https://x.example/go?redirect=${enc('https://b.example/p?v=123&list=2')}`
  assert.equal(redactText(plainRedirect), plainRedirect, '普通 redirect 不误伤')
  // YAML 块：不吞同缩进兄弟键。
  const yamlOut = redactText(`token: |\n  ${V(30)}\nnote: keep\nsite: bili`)
  assert.equal(yamlOut.includes('note: keep'), true, 'YAML 兄弟键保留：' + yamlOut)
  assert.equal(yamlOut.includes('site: bili'), true)
  assert.equal(yamlOut.includes(V(30)), false)
})

test('fix9 V8-2 新变体表驱动：流式数组/HTML input 与 textarea/引号裸值/中文同义词/新分隔符/断裂 JWT', () => {
  const V = (n) => `zzf9leak${n}Abc42`
  const jw = 'eyJleHAiOj' + '.' + 'abcdefgh' + '.' + 'ijklmnop'
  const cases = [
    ['流式数组两项', `token: [${V(1)}, ${V(2)}]`, [V(1), V(2)]],
    ['流式数组引号两项', `note: token = ["${V(3)}", '${V(4)}']`, [V(3), V(4)]],
    ['JSON 未引号键数组', `{ token: [${V(5)}, ${V(6)}] }`, [V(5), V(6)]],
    ['HTML input 双引号', `<input name="token" value="${V(7)}">`, [V(7)]],
    ['HTML input 单引号', `<input name='token' value='${V(8)}'>`, [V(8)]],
    ['HTML input value 在前', `<input value="${V(9)}" id="api_key" type="text">`, [V(9)]],
    ['HTML input 不敏感不动', `<input name="note" value="keep9">`, []],
    ['HTML textarea 双引号', `<textarea name="token">${V(10)}</textarea>`, [V(10)]],
    ['HTML textarea 单引号', `<textarea id='secret'>${V(11)}</textarea>`, [V(11)]],
    ['紧邻中文引号裸值', `token“${V(12)}”`, [V(12)]],
    ['紧邻 ASCII 引号裸值', `token "${V(13)}"`, [V(13)]],
    ['中文引号包裹键与值', `“token”：“${V(14)}”`, [V(14)]],
    ['单引号包裹键与值', `'token': '${V(15)}'`, [V(15)]],
    ['冒号 + 中文引号值', `token：“${V(16)}”`, [V(16)]],
    ['中文 密钥是', `密钥是 ${V(17)}`, [V(17)]],
    ['中文 密钥全角冒号', `密钥：${V(18)}`, [V(18)]],
    ['中文 密码冒号', `密码：${V(19)}`, [V(19)]],
    ['中文 口令空格', `口令 ${V(20)}`, [V(20)]],
    ['中文 密码空格', `密码 ${V(21)}`, [V(21)]],
    ['中文 秘钥', `秘钥=${V(22)}`, [V(22)]],
    ['中文 凭据', `凭据：${V(23)}`, [V(23)]],
    ['中文 令牌', `令牌为 ${V(24)}`, [V(24)]],
    ['中文 验证码', `验证码: ${V(25)}`, [V(25)]],
    ['中文 授权码', `授权码\t${V(26)}`, [V(26)]],
    ['中文引号值', `密码：“${V(27)}”`, [V(27)]],
    ['制表符分隔', `token\t${V(28)}`, [V(28)]],
    ['双冒号分隔', `token:: ${V(29)}`, [V(29)]],
    ['全角冒号+半角冒号', `token：:${V(30)}`, [V(30)]],
    ['断裂 JWT 短段', jw, ['eyJleHAi', 'abcdefgh', 'ijklmnop']],
  ]
  for (const [name, input, secrets] of cases) {
    const out = redactText(input)
    for (const secret of secrets) {
      assert.equal(out.includes(secret), false, `${name}：不得残留 ${secret} => ${out}`)
    }
    if (secrets.length) assert.ok(out.includes(REDACT_MASK), `${name}：应出现掩码 => ${out}`)
    assert.equal(redactText(out), out, `${name}：重复脱敏应幂等 => ${out}`)
  }
  assert.equal(redactText('<input name="note" value="keep9">'), '<input name="note" value="keep9">')
  for (const word of ['密钥', '秘钥', '密码', '口令', '凭据', '令牌', '验证码', '授权码']) {
    assert.equal(isSensitiveKey(word), true, `${word} 应进敏感强表`)
  }
})

test('fix9 V8-2 误掩收窄：23 体保持原样（verify8 §6.2）+ 普通路径 M12/M13 并保留敏感路径掩码', () => {
  const keepCases = [
    ['M01 16 位订单号', '订单号 2026122000012345'],
    ['M02 BV 号', '视频 BV1xx411c7mD 很好看'],
    ['M03 日期时间', '时间 2026-12-20 12:30:45'],
    ['M04 价格', '价格 19.9 元'],
    ['M06 token 词+时间戳', 'token 1720000000123'],
    ['M07 session 词+时间戳', 'session 1720000000123'],
    ['M08 sid 短号', 'sid 1080'],
    ['M09 16 位纯数字', '编号 1234567890123456'],
    ['M10 正常视频 URL', 'https://www.bilibili.com/video/BV1xx411c7mD?p=1&t=12'],
    ['M11 有空格 URL', '页面 https://example.com/watch?v=abc&list=2 好看'],
    ['M12 句子里的 POSIX 路径', '文件 路径 /home/user/video/123 是视频目录'],
    ['M13 Windows 路径', '文件 路径 C:\\Users\\Alice\\x.json 已保存'],
    ['M14 hash: 后 sha256', 'hash: ' + 'a1b2c3d4'.repeat(8)],
    ['M17 普通 5 位编号', '房间号 10001 已开'],
    ['M18 g1', '成员 g1 在列表里'],
    ['M19 8 位码', '编号 12345678 完成'],
    ['M20 版本', '版本 v1.2.3'],
    ['M21 非 URL 参数 sign=', 'sign=abcd1234'],
    ['M23 长标题含 10 位数字', '标题 ' + '好看的视频'.repeat(4) + ' 1234567890'],
    ['M24 紧凑时间戳', '回落 20261220123000'],
    ['M25 URL q/token 普通词', 'https://example.com/watch?q=token&lang=zh'],
    ['M27 Windows 相对路径', 'videos\\2026\\深海\\第3集.mp4'],
    ['M29 Accept 头', 'Accept: application/json, text/plain'],
    ['M30 key: value', 'key: value'],
  ]
  let kept = 0
  for (const [name, text] of keepCases) {
    assert.equal(redactText(text), text, `${name} 不应被误伤`)
    kept += 1
  }
  assert.equal(kept, 24)
  // 普通路径保持原样；含敏感段/凭据段的路径仍整串掩。
  for (const text of [
    '路径 \\\\server\\share\\a.txt 结束',
    '路径 /Users/alice/.config 与 /root/.ssh/id_rsa 都是文件',
    '路径 C:\\Users\\Alice\\x.json 结束',
  ]) {
    assert.equal(redactText(text), text, '普通路径不应被误伤：' + text)
  }
  for (const text of [
    '路径 C:\\Users\\Alice\\secret\\x.json 结束',
    '路径 /home/user/token/abc.txt 是文件',
    '路径 /root/.ssh/cookie/id',
  ]) {
    const out = redactText(text)
    assert.equal(out.includes(REDACT_MASK), true, '敏感路径应掩码：' + text)
    assert.ok(!out.includes('Alice\\secret') && !out.includes('/home/user/token') && !out.includes('/root/.ssh/cookie'), '敏感路径不得残留')
  }
  // 中文正文里的同义键词（后接中文/非分隔）不误伤。
  for (const text of [
    '密码写 passwd 也没关系，这里没有冒号等号',
    '验证码错误 (Code: -105)',
    '平台要验证码',
    '请保管好你的口令，不要告诉别人',
  ]) {
    assert.equal(redactText(text), text, '中文正文不应误伤：' + text)
  }
})

test('fix9 V8-3 ID 类字段跳过手机号/QQ 规则但凭据仍掩；isIdFieldKey 判定', () => {
  const idFields = {
    userId: '1234567890', senderId: '1234567890', chatId: '1234567890', groupId: '1234567890',
    channelId: '1234567890', selfId: '1234567890', botId: '1234567890', ownerId: '1234567890',
    uid: '1234567890', mid: '10001', targetId: '1234567890', peerId: '1234567890',
    id: '1234567890', accountId: '1234567890', account_id: '1234567890', videoId: '1234567890',
  }
  const out = deepRedact(idFields)
  for (const key of Object.keys(idFields)) {
    assert.equal(out[key], idFields[key], `ID 字段 ${key} 的 QQ/uid 类 ID 不应被改写`)
  }
  // fix11 N12：只有字段名恰为 id 时，手机/身份证/银行卡形态仍掩（QQ 号/hex/uid 类仍豁免）。
  for (const value of ['138-0013-8000', '138.0013.8000', '13812345678', '110105199001011234', '4111111111111111']) {
    assert.equal(deepRedact({ id: value }).id, '***', `id 字段 PII 形态应掩：${value}`)
  }
  assert.equal(deepRedact({ id: 'a' + '13812345678' + 'b'.repeat(116) }).id.includes('13812345678'), false, '128 字字母数字单 ID 内嵌手机仍掩')
  assert.equal(deepRedact({ id: 'a' + '13812345678' + 'b'.repeat(117) }).id.includes('13812345678'), false, '129 字同样掩')
  // 其余平台 ID 字段（userId/ownerId/uid/accountUid/owners 等）维持 V8-3：不因手机号规则改写。
  assert.equal(deepRedact({ userId: '13812345678' }).userId, '13812345678', 'userId 保留假 QQ 号')
  assert.equal(deepRedact({ ownerId: '13812345678' }).ownerId, '13812345678')
  assert.equal(deepRedact({ accountUid: '2631645000000000001' }).accountUid, '2631645000000000001')
  assert.deepEqual(deepRedact({ owners: ['13812345678', '13900139000'] }).owners, ['13812345678', '13900139000'])
  assert.equal(redactIdText('1234567890'), '1234567890', '10 位 uid 仍豁免')
  assert.equal(redactIdText('5fde8feb41ba156511f50176c897146c'), '5fde8feb41ba156511f50176c897146c', 'hex 仍豁免')
  const text = deepRedact({ note: '13800138000', reason: '联系 13800138000', nickName: '13800138000' })
  assert.equal(text.note.includes('13800138000'), false, '自由文本手机号仍掩')
  assert.equal(text.reason.includes('13800138000'), false, 'reason 手机号仍掩')
  assert.equal(text.nickName.includes('13800138000'), false, '昵称手机号仍掩')
  // ID 字段内的凭据类内容照常掩。
  const creds = deepRedact({
    userId: 'Cookie: ck9abc123',
    chatId: 'https://x.example/a?token=tok9abc123',
    groupId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.eyJleHAiOjE3MDAwMDAwMDB9',
    ownerId: '笔记 13800138000',
  })
  assert.equal(creds.userId.includes('ck9abc123'), false, 'ID 字段 cookie 仍掩')
  assert.equal(creds.chatId.includes('tok9abc123'), false, 'ID 字段 token 仍掩')
  assert.equal(creds.groupId, '***', 'ID 字段 JWT 仍掩')
  // fix10：ID 字段里混中文/空格的自由文本不再整体豁免，否则 `id: "笔记 138…"` 会放行手机号。
  assert.equal(creds.ownerId, '笔记 ***', 'ID 字段自由文本仍走完整规则')
  // 敏感键整值掩优先于 ID 规则。
  const secret = deepRedact({ token: '13800138000', DedeUserID: '13800138000', apiKey: '13800138000' })
  assert.equal(secret.token, '***')
  assert.equal(secret.DedeUserID, '***')
  assert.equal(secret.apiKey, '***')
  // QQ 群上下文数字：文本字段掩、chatId 字段不掩。
  assert.equal(deepRedact({ note: 'QQ群 1234567890' }).note.includes('1234567890'), false)
  assert.equal(deepRedact({ chatId: 'QQ群 1234567890' }).chatId, 'QQ群 ***')
  // 负例：普通英文单词不是 ID 字段。
  for (const key of ['valid', 'paid', 'android', 'grid', 'sessionid', 'video', 'identity']) {
    assert.equal(isIdFieldKey(key), false, `${key} 不应判为 ID 字段`)
  }
  for (const key of ['id', 'ID', 'uid', 'mid', 'userId', 'user_id', 'userID', 'chatId', 'groupId', 'accountId']) {
    assert.equal(isIdFieldKey(key), true, `${key} 应判为 ID 字段`)
  }
  // fix10：哈希/键类与 ID 列表键也按 ID 字段处理，避免 64-hex 被数字规则误掩。
  for (const key of [
    'codeHash', 'convKey', 'scopeKey', 'idempotencyKey', 'keys', 'hash',
    'ids', 'uids', 'mids', 'owners', 'atusers', 'atUsers', 'mediaIds', 'ownerUid', 'accountUid', 'targetUID',
  ]) {
    assert.equal(isIdFieldKey(key), true, `${key} 应判为 ID/键字段`)
  }
  for (const key of ['tokenizer', 'secretary', 'key', 'keyword', 'hashtag', 'monkey', 'valid', 'videoIdsx']) {
    assert.equal(isIdFieldKey(key), false, `${key} 不应判为 ID/键字段`)
  }
})

test('fix10 性能：100KB 病态输入每条 <200ms、四条合计 <500ms（邮箱/中文引号/嵌套/长串）', () => {
  const pad = (s) => s.repeat(Math.ceil(100000 / s.length)).slice(0, 100000)
  const nested = '{"a":'.repeat(50) + '"token":"jwtLikeToken42"' + '}'.repeat(50)
  const cases = [
    ['长字母数字串', pad('aZ0')],
    ['大量未闭合中文引号', pad('密码：“')],
    ['50 层嵌套 JSON', nested + 'x'.repeat(100000 - nested.length)],
    ['长邮箱样串', pad('user.name+tag@example.com')],
  ]
  const times = []
  for (const [name, input] of cases) {
    const t0 = performance.now()
    redactText(input)
    const ms = performance.now() - t0
    times.push(ms)
    assert.ok(ms < 200, `${name} 耗时 ${ms}ms 超过 200ms`)
  }
  const total = times.reduce((a, b) => a + b, 0)
  assert.ok(total < 500, `四条合计 ${total}ms 超过 500ms`)
})

test('fix10 功能误伤：64-hex 随机 3000 样本 0 改写；哈希/键/ID 列表/owners 落盘原样（fix11 N12 只收紧 id 字段）', () => {
  // 固定种子的伪随机十六进制串（假数据，不联网）。
  const chars = '0123456789abcdef'
  let seed = 123456789
  const rnd = () => {
    seed = (Math.trunc(seed * 1103515247 + 12345) % 2147484648) >>> 0
    return seed / 2147484648
  }
  const hex = (n) => {
    let s = ''
    for (let i = 0; i < n; i += 1) s += chars[Math.floor(rnd() * 16)]
    return s
  }
  let changed = 0
  for (let i = 0; i < 3000; i += 1) {
    const v = hex(64)
    if (redactText(v) !== v) changed += 1
  }
  assert.equal(changed, 0, '64-hex 随机样本不得被任何数字规则改写')
  // 64-hex 中间恰好有 11 位手机号窗口：字母数字边界挡住。
  const embedded = 'abcd' + '13812345678' + 'ef01'.repeat(12)
  assert.equal(redactText(embedded), embedded, 'hex 中的手机号窗口不误掩')
  // 19 位 B 站 uid 形态（在 accountUid 等平台 ID 字段仍按 V8-3 原样）。
  const snow = '2631645000000000001'
  // ID/键字段在 deepRedact 走 redactIdText：单个 QQ/uid 类 ID 原样（假 QQ 号用手机形态值）。
  const cases = {
    id: '1234567890', userId: '13812345678', uid: '1234567890', mid: '10001',
    codeHash: hex(64), convKey: hex(40), scopeKey: hex(32), idempotencyKey: hex(64),
    keys: [hex(32), hex(48)], owners: ['13812345678', '13900139000'],
    atUsers: ['13812345678'], mediaIds: ['13812345678'], ids: ['13812345678'], accountUid: snow,
  }
  assert.deepEqual(deepRedact(cases), cases, 'ID/哈希/键/列表字段不得被改写')
  // fix11 N12：仅字段名恰为 id 时，手机/身份证/银行卡形态仍掩；平台 ID 字段（userId/owners/accountUid）仍原样。
  for (const value of ['13812345678', '138-0013-8000', '110105199001011234', '4111111111111111']) {
    assert.equal(deepRedact({ id: value }).id, '***', `id 字段 PII 形态应掩：${value}`)
  }
  assert.equal(deepRedact({ userId: '13812345678' }).userId, '13812345678')
  assert.deepEqual(deepRedact({ owners: ['13812345678', '13900139000'] }).owners, ['13812345678', '13900139000'])
  assert.equal(deepRedact({ mediaIds: ['13812345678'] }).mediaIds[0], '13812345678')
  assert.equal(deepRedact({ accountUid: snow }).accountUid, snow)
  // 非单 ID 形态（含空格/中文的自由文本）仍走完整规则，不能借 ID 字段放行凭据。
  assert.equal(deepRedact({ ownerId: '主人 13812345678' }).ownerId, '主人 ***')
  assert.equal(deepRedact({ ownerId: 'Cookie: abc123' }).ownerId, 'Cookie: ***')
  assert.equal(redactIdText('13812345678'), '13812345678', '非 id 字段公共 redactIdText 仍按 V8-3 豁免')
  assert.equal(redactIdText('138-0013-8000'), '138-0013-8000')
  assert.equal(redactIdText('Cookie: abc123'), 'Cookie: ***')
  assert.equal(redactIdText('token: abc123'), 'token=***')
  // 落盘出口 redactDb：owners 数组原样（假 QQ 号）；凭据字段仍掩。
  const disk = redactDb({ social: { owners: ['13812345678', '13900139000'] }, note: 'Cookie: abc123' })
  assert.deepEqual(disk.social.owners, ['13812345678', '13900139000'], 'owners 落盘不变')
  assert.equal(disk.note.includes('abc123'), false, '非 ID 字段凭据仍掩')
})

test('fix10 吞文：Cookie 只掩到行尾（不吃 Host:）、key=value 在 , ; & 空白终止', () => {
  assert.equal(redactText('Cookie: abc123\nHost: example.com\nX-Next: keep42'), 'Cookie: ***\nHost: example.com\nX-Next: keep42')
  // 缩进续行仍属 Cookie 头的一部分（收口为 ***），但下一行头不再被吞；无缩进下一行原样。
  assert.equal(redactText('Cookie: abc123\n  folded=def456\nHost: example.com'), 'Cookie: ***\nHost: example.com')
  assert.equal(redactText('token=xxx,uid=10001,host=x'), 'token=***,uid=10001,host=x')
  assert.equal(redactText('msToken=msSecret42; ttwid=ttwSecret42'), 'msToken=***; ttwid=***')
  assert.equal(redactText('Cookie: [abc123, def456]'), 'Cookie: [***, ***]')
  // 已掩的数组/值再跑一次不变形（幂等）。
  const once = redactText('口令: [abc123, def456]')
  assert.equal(once, '口令: [***, ***]')
  assert.equal(redactText(once), once)
})

test('fix10 P1 常见格式：身份证/银行卡 Luhn/手机变体/XML/curl/中文键/流式数组/JWT/多冒号/零宽', () => {
  // 全角字母数字折叠（仅字母数字与冒号等号；中文标点保留）。
  assert.equal(redactText('SESSDATA：abc123'), 'SESSDATA=***')
  assert.equal(redactText('今天 ＶＩＰ，真好看！'), '今天 VIP，真好看！')
  // 零宽字符。
  assert.equal(redactText('to\u200bken: abc123'), 'token=***')
  assert.equal(redactText('电话 138\u200b0013\u200b8000 结束'), '电话 *** 结束')
  // 身份证 18 位（含 X 校验位）。
  assert.equal(redactText('证件 110105199001011234 结束'), '证件 *** 结束')
  assert.equal(redactText('证件 11010519900101123X 结束'), '证件 *** 结束')
  // 手机号变体。
  assert.equal(redactText('打（138）0013 8000 找他'), '打*** 找他')
  assert.equal(redactText('打 138.0013.8000 找他'), '打 *** 找他')
  assert.equal(redactText('打 +86 138-0013-8000 找他'), '打 *** 找他')
  // 银行卡：只有 Luhn 通过才掩；非 Luhn 订单号原样。
  assert.equal(redactText('卡号 4111111111111111'), '卡号 ***')
  assert.equal(redactText('卡号 6222 0202 0000 0000'), '卡号 6222 0202 0000 0000')
  assert.equal(redactText('订单 6222020000000001'), '订单 6222020000000001')
  // XML/HTML 元素。
  assert.equal(redactText('<token>abc123</token>'), '<token>***</token>')
  assert.equal(redactText('<note>abc123</note>'), '<note>abc123</note>')
  assert.equal(redactText('<input name="user_pass" value="abc123">'), '<input name="user_pass" value="***">')
  // curl 参数。
  assert.equal(redactText('curl -H "Cookie: abc123" https://x'), 'curl -H "Cookie: ***" https://x')
  assert.equal(redactText('curl -b "abc123; uid=1" https://x'), 'curl -b "***" https://x')
  assert.equal(redactText('curl --cookie=abc123 https://x'), 'curl --cookie=*** https://x')
  assert.equal(redactText('curl --token abc123 https://x'), 'curl --token *** https://x')
  // 中文键（JSON 双/单引号、密钥为/是、中文数组）。
  assert.equal(redactText('{"密码": "abc123"}'), '{"密码": "***"}')
  assert.equal(redactText("{'密码': 'abc123'}"), "{'密码': '***'}")
  assert.equal(redactText('密钥为：abc123 结束'), '密钥为：*** 结束')
  assert.equal(redactText('密码是：abc123 结束'), '密码是：*** 结束')
  assert.equal(redactText('口令: [abc123, def456]'), '口令: [***, ***]')
  assert.equal(redactText('{"密码": ["abc123", "def456"]}'), '{"密码": ["***", "***"]}')
  assert.equal(redactText('token: [[aa1], [bb2]]'), 'token: [[***], [***]]')
  // 强键 pass/passwd/pwd、多冒号、JWT 带 = padding、引号键空格引号值。
  assert.equal(redactText('pass: abc123'), 'pass=***')
  assert.equal(redactText('passwd: abc123'), 'passwd=***')
  assert.equal(redactText('pwd: abc123'), 'pwd=***')
  assert.equal(redactText('token::: abc123'), 'token=***')
  assert.equal(redactText('jwt eyJhbGciOiJIUzI1NiJ9.eyJyb2wiOiJ1c2VyIn0.c2lnbmF0dXJlMTIzNDU2Nzg5== end'), 'jwt *** end')
  assert.equal(redactText('"token" "abc123"'), '"token" "***"')
})

test('fix10 收窄回归：verify9 中文正文与普通文案保持原样（做成测试）', () => {
  const keeps = [
    '我的密码是忘了',
    '密码：我也忘了',
    '密码：忘了',
    '口令是什么意思',
    '验证码收不到',
    '密码写错了怎么办',
    '今天天气很好，我们去看视频吧。',
    '真好看！谁懂啊？收藏了～',
    '密码写 passwd 也没关系，这里没有冒号等号',
    '请保管好你的口令，不要告诉别人',
    '视频 BV1xx411c7mD 时长 03:21',
    '时间 2026-12-20 12:30:45',
    '价格 19.9 元',
  ]
  for (const text of keeps) assert.equal(redactText(text), text, `不得误伤：${text}`)
})

test('fix10 audit.redact：平台 ID/键字段保留手机号与 64-hex（fix11 仅 id 字段收紧）；凭据/自由文本仍掩；敏感键整值掩', () => {
  const hexKey = 'a3f9c2d4e5b6789012ab34cd56ef7890a3f9c2d4e5b6789012ab34cd56ef7890'
  const hexHash = 'deadbeef'.repeat(8)
  const input = {
    actor: { userId: '13812345678', uin: '13900139000' },
    target: { ownerId: '13812345678', groupId: '1234567890' },
    accountUid: '2631645000000000001',
    id: '138-0013-8000',
    idempotencyKey: hexKey,
    keys: [hexKey],
    owners: ['13812345678'],
    codeHash: hexHash,
    note: '手机 13812345678 登录',
    token: 'abc123',
    nested: { '密钥': 'abc123', convKey: hexKey },
  }
  const out = auditRedact(input)
  assert.deepEqual(out.actor, { userId: '13812345678', uin: '13900139000' }, 'actor ID 字段保留')
  assert.deepEqual(out.target, { ownerId: '13812345678', groupId: '1234567890' }, 'target ID 字段保留')
  assert.equal(out.accountUid, '2631645000000000001')
  assert.equal(out.id, '***', 'fix11 N12：id 字段手机形态掩')
  assert.equal(out.idempotencyKey, hexKey)
  assert.deepEqual(out.keys, [hexKey])
  assert.deepEqual(out.owners, ['13812345678'])
  assert.equal(out.codeHash, hexHash)
  assert.equal(out.note.includes('13812345678'), false, '自由文本手机号仍掩')
  assert.equal(out.token, '***', '敏感键整值掩')
  assert.equal(out.nested['密钥'], '***')
  assert.equal(out.nested.convKey, hexKey, '嵌套键字段保留')
  assert.deepEqual(input.actor, { userId: '13812345678', uin: '13900139000' }, '不改入参')
})

test('fix11 N1 Markdown/星号/反引号包裹键值与纯掩幂等', () => {
  const cases = [
    ['**token**=AA1fake', '**token**=***'],
    ['**密码**：AA1fake', '**密码**：***'],
    ['`token`=AA1fake', '`token`=***'],
    ['`密码`：AA1fake', '`密码`：***'],
    ['token=**AA1fake**', 'token=***'],
    ['密码：**AA1fake**', '密码：***'],
    ['token=*AA1fake*', 'token=***'],
    ['token=AA1fake*', 'token=***'],
    ['token=**AA1fake', 'token=***'],
    ['token=aa**bb**cc', 'token=***'],
    ['token=**', 'token=***'],
    ['Cookie: AA1fake@BB2host', 'Cookie: ***'],
  ]
  for (const [input, expected] of cases) {
    const once = redactText(input)
    assert.equal(once, expected, input)
    assert.equal(redactText(once), once, `幂等：${input}`)
  }
  for (const stable of ['token=***', '密码：***', 'Cookie: ***', 'token: [***, ***]']) {
    assert.equal(redactText(stable), stable, `已掩形态幂等：${stable}`)
  }
  // 未掩的真值不能被后一个星号守卫误跳（N1 原根因）。
  assert.equal(redactText('token=**AA1fake**extra').includes('AA1fake'), false)
})

test('fix11 N2 数组 4096 上限/未闭合/引号内括号/转义引号：S9 不漏且幂等', () => {
  const cases = [
    'token: ["' + 'A'.repeat(4082) + '", "S9leak99"]',
    'token: ["' + 'A'.repeat(4083) + '", "S9leak99"]',
    '{"token": ["' + 'A'.repeat(4082) + '", "S9leak99"]}',
    '{"token": ["' + 'A'.repeat(4083) + '", "S9leak99"]}',
    'token: ["' + 'A'.repeat(4200) + '", "S9leak99"]',
    'token: ["a]b", "S9leak99"]',
    'token: ["a[b", "S9leak99"]',
    'token: ["a\\"]b", "S9leak99"]',
    'token: ["AA1fake", "S9leak99"',
    '{"token": ["AA1fake", "S9leak99"',
    '{"token": ["AA1fake", ["deep", "S9leak99"]]}',
  ]
  for (const input of cases) {
    const once = redactText(input)
    assert.equal(once.includes('S9leak99'), false, `S9 泄漏：${input.slice(0, 40)}`)
    assert.equal(once.includes('AA1fake'), false, `AA1 泄漏：${input.slice(0, 40)}`)
    assert.equal(once.includes('***'), true, '应有掩码')
    assert.equal(redactText(once), once, `幂等：${input.slice(0, 40)}`)
  }
  assert.equal(redactText('token: ["AA1fake", "S9leak99"'), 'token: [***', '未闭合掩到行尾')
  assert.equal(redactText('token: ["AA1fake", "S9leak99"'), 'token: [***')
  assert.equal(
    redactText('{"token": ["AA1fake", "S9leak99"}\n"next": "keep"'),
    '{"token": [***\n"next": "keep"',
    '未闭合只掩到行尾，不吞下一行',
  )
  assert.equal(redactText('{"token": ["a]b", "S9leak99"]}'), '{"token": ["***", "***"]}')
})

test('fix11 N3/N4 HTML textarea 与 XML：İ 错位/嵌套同名/中文标签/未闭合/超长名', () => {
  for (const n of [1, 11, 20]) {
    const pre = 'İ'.repeat(n)
    const xml = redactText(pre + '<token>AA1fake</token>')
    assert.equal(xml, pre + '<token>***</token>', `İ×${n} XML`)
    const ta = redactText(pre + '<textarea name="token">AA1fake</textarea>')
    assert.equal(ta, pre + '<textarea name="token">***</textarea>', `İ×${n} textarea`)
    assert.equal(redactText(xml), xml)
    assert.equal(redactText(ta), ta)
  }
  assert.equal(redactText('<token>AA1fake<token>BB2fake</token>CC3fake</token>'), '<token>***</token>', '同名嵌套配平')
  assert.equal(redactText('<token>AA1fake'), '<token>***', 'XML 未闭合保守掩')
  assert.equal(redactText('<密码>AA1fake</密码>'), '<密码>***</密码>', '中文同名标签')
  const longTag = 'token_' + 'a'.repeat(35)
  assert.equal(redactText('<' + longTag + '>AA1fake</' + longTag + '>'), '<' + longTag + '>***</' + longTag + '>', '41 字敏感标签')
  const over = 'token_' + 'a'.repeat(300)
  const overOut = redactText('<' + over + '>AA1fake</' + over + '>')
  assert.equal(overOut.includes('AA1fake'), false, '超 256 敏感标签保守掩')
  assert.equal(redactText(overOut), overOut, '超长标签幂等')
  const nestedTa = '<textarea name="token">AA1fake<textarea name="token">BB2fake</textarea>CC3fake</textarea>'
  assert.equal(redactText(nestedTa), '<textarea name="token">***</textarea>', 'textarea 同名嵌套')
  const openTa = '<textarea name="token">AA1fake\nHost: example.com'
  const openOut = redactText(openTa)
  assert.equal(openOut, '<textarea name="token">***\nHost: example.com', '未闭合 textarea 掩到行尾')
  assert.equal(redactText(openOut), openOut)
  assert.equal(redactText('<token>AA1fake</token>\n<textarea name="token">BB2fake</textarea>'), '<token>***</token>\n<textarea name="token">***</textarea>')
})

test('fix11 N5 Cookie/Authorization 头值整段掩：引号/数组/标点停步/折叠续行/幂等', () => {
  const eq = [
    ['Cookie: "AA1fake" extra Host: x', 'Cookie: "***" extra Host: x'],
    ['Cookie: [AA1fake, BB2fake]', 'Cookie: [***, ***]'],
    ['Cookie: [AA1fake, BB2fake', 'Cookie: [***'],
    ['Cookie: AA1fake@BB2host', 'Cookie: ***'],
    ['Cookie: AA1fake，后面保留', 'Cookie: ***，后面保留'],
    ['Cookie: AA1fake\n  folded=BB2fake\nHost: example.com', 'Cookie: ***\nHost: example.com'],
    ['Authorization: Bearer AA1fake@x', 'Authorization: ***'],
    ['Proxy-Authorization: AA1fake#B2', 'Proxy-Authorization: ***'],
    ['看 Cookie: hdrLeak1cookie=ckLeak2 SESSDATA%3DsdLeak3，尾巴保留', '看 Cookie: ***，尾巴保留'],
  ]
  for (const [input, expected] of eq) {
    const once = redactText(input)
    assert.equal(once, expected, input)
    assert.equal(redactText(once), once, `幂等：${input}`)
  }
  assert.equal(redactText('Cookie: abc123\nHost: example.com\nX-Next: keep42'), 'Cookie: ***\nHost: example.com\nX-Next: keep42')
  assert.equal(redactText('Cookie: []'), 'Cookie: []')
  assert.equal(redactText('authorization=Bearer AA1fake'), 'authorization=*** ***')
  assert.equal(redactText('curl -H "Cookie: abc123" https://x'), 'curl -H "Cookie: ***" https://x')
})

test('fix11 C 强键词/L20 量词/银行卡上下文 + N12 ID PII', () => {
  for (const s of [
    '校验码：AA1fake', '安全码=AA1fake', '动态码: AA1fake', '凭证：AA1fake',
    'jwt=AA1fake', 'otp: AA1fake', 'vcode=AA1fake', 'secretkey=AA1fake', 'secret_key: AA1fake',
  ]) {
    const out = redactText(s)
    assert.equal(out.includes('AA1fake'), false, `新强键词应掩：${s}`)
    assert.equal(redactText(out), out)
  }
  for (const keep of ['密码是 8 位数字', '验证码是 6 位数字', '密码是 12 位', '密码是 6 位', '验证码是 6 个字符', '密码是 12 个字符']) {
    assert.equal(redactText(keep), keep, `L20 量词句不得误掩：${keep}`)
  }
  assert.equal(redactText('密码：AA1fake'), '密码：***')
  // N13：裸 16-19 位过 Luhn 不再一律当卡号。
  for (const keep of ['订单号 4111111111111111 已发货', 'ORD-4111111111111111', '4111 1111 1111 1111 1111', '4111111111111112']) {
    assert.equal(redactText(keep), keep, `N13 无卡上下文/分组不掩：${keep}`)
  }
  assert.equal(deepRedact({ orderNo: '4111111111111111' }).orderNo, '4111111111111111')
  assert.equal(redactText('卡号 4111111111111111'), '卡号 ***')
  assert.equal(redactText('银行卡 4111111111111111'), '银行卡 ***')
  assert.equal(redactText('尾号 4111111111111111'), '尾号 ***')
  assert.equal(redactText('card 4111111111111111'), 'card ***')
  assert.equal(redactText('4111 1111 1111 1111'), '***', '4-4-4-4 分组掩')
  // N12：仅 id 字段 PII 形态仍掩；其余平台 ID 字段（userId/ownerId/uid）维持 V8-3 豁免。
  assert.equal(deepRedact({ id: '138-0013-8000' }).id, '***')
  assert.equal(deepRedact({ id: '138.0013.8000' }).id, '***')
  assert.equal(deepRedact({ id: '110105199001011234' }).id, '***')
  assert.equal(deepRedact({ id: '4111111111111111' }).id, '***')
  assert.equal(deepRedact({ id: 'a' + '13812345678' + 'b'.repeat(116) }).id.includes('13812345678'), false)
  assert.equal(deepRedact({ id: 'a' + '13812345678' + 'b'.repeat(117) }).id.includes('13812345678'), false)
  assert.equal(deepRedact({ id: '笔记 138-0013-8000' }).id, '笔记 ***')
  assert.equal(deepRedact({ id: '1234567890' }).id, '1234567890')
  assert.equal(deepRedact({ uid: '10001' }).uid, '10001')
  assert.equal(deepRedact({ userId: '138-0013-8000' }).userId, '138-0013-8000')
  assert.equal(deepRedact({ ownerId: '13812345678' }).ownerId, '13812345678')
  assert.equal(deepRedact({ uid: '110105199001011234' }).uid, '110105199001011234')
  assert.equal(deepRedact({ accountUid: '2631645000000000001' }).accountUid, '2631645000000000001')
  assert.equal(deepRedact({ receipt: { id: '4111111111111111' } }).receipt.id, '4111111111111111', '回执信封里的 id 是回执号，不受 id 收紧')
})

test('fix11 A 层：已登记凭据精确值任意格式兜底 + 未登记不受影响 + 100KB/50 值性能', () => {
  clearSecretValues()
  const sec = 'FakeCookieValue42'
  const secQuoted = 'Fake"Quote\\Secret42'
  try {
    assert.equal(registerSecretValue('short'), false, '短于 8 不收')
    assert.equal(registerSecretValue(1234567890), false, '非字符串不收')
    assert.equal(registerSecretValue(sec), true)
    assert.equal(registerSecretValue(secQuoted), true)
    const enc = encodeURIComponent(sec)
    const jsoned = JSON.stringify({ x: secQuoted })
    const samples = [
      '看 **' + sec + '** 结束',
      '| 列1 | 列2 |\n| --- | ' + sec + ' |',
      '<x>' + sec + '</x>',
      'token: [' + sec,
      'İ<textarea name="token">' + sec + '</textarea>',
      'token = """\n' + sec + '\n"""',
      '前缀『' + sec + '』后缀',
      '含编码 ' + enc + ' 结束',
      '含引号键 `密码`：' + sec,
      jsoned,
    ]
    for (const input of samples) {
      const out = redactText(input)
      assert.equal(out.includes(sec), false, `登记值不得出现：${input.slice(0, 30)}`)
      assert.equal(out.includes(secQuoted), false, `登记引号值不得出现：${input.slice(0, 30)}`)
      assert.equal(out.includes(enc), false, '登记值 URL 编码形态也被掩')
      assert.equal(out.includes('Fake\\"Quote\\\\Secret42'), false, '登记值 JSON 转义形态也被掩')
      assert.equal(out.includes('***'), true, '应有掩码')
      assert.equal(redactText(out), out, `幂等：${input.slice(0, 30)}`)
    }
    // 未登记普通文本不受影响；清除登记后恢复原样。
    assert.equal(redactText('普通文本没有任何登记值'), '普通文本没有任何登记值')
    clearSecretValues()
    assert.equal(redactText('普通文本 ' + sec + ' 结束'), '普通文本 ' + sec + ' 结束')
    assert.equal(redactText(secQuoted), secQuoted)
    // 性能：100KB + 50 个登记值 < 200ms。
    const values = []
    for (let i = 0; i < 50; i += 1) {
      const v = 'FakeSecred_' + String(i) + '_Value42'
      values.push(v)
      registerSecretValue(v)
    }
    const chunk = '普通正文段落 ' + values.join(' ')
    let big = ''
    while (big.length < 100000) big += chunk
    big = big.slice(0, 100000)
    const t0 = performance.now()
    const masked = redactText(big)
    const ms = performance.now() - t0
    assert.ok(ms < 200, `A 层 100KB+50 登记值耗时 ${ms}ms 超过 200ms`)
    for (const v of values) assert.equal(masked.includes(v), false, `登记值 ${v} 应被掩`)
    assert.equal(redactText(masked), masked, 'A 层性能用例幂等')
  } finally {
    clearSecretValues()
  }
})

test('lead：newId 内部编号（job_<32hex>）在 id 字段不被内嵌手机号规则改写；裸手机号 id 仍掩', async () => {
  const { randomUUID } = await import('node:crypto')
  for (const s of ['job_ab13800138000cdef0123456789abcde', 'job_13912345678abcdefabcdefabcdefabc']) assert.equal(redactIdText(s, null, true), s)
  let changed = 0
  for (let i = 0; i < 20000; i++) { const s = 'job_' + randomUUID().replace(/-/g, ''); if (redactIdText(s, null, true) !== s) changed++ }
  assert.equal(changed, 0)
  assert.equal(redactIdText('13800138000', null, true), REDACT_MASK)
  assert.notEqual(redactIdText('user_13800138000zz', null, true), 'user_13800138000zz')
})
