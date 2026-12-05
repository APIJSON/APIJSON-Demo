/**
 * 解析 Charles 新版 .chlsj（Charles JSON Session File，UTF-8 JSON 数组）并转成 APIAuto Document + TestRecord 记录，
 * 输出格式与 Charles.js 的 charlesSessionToDocuments 完全一致：{ groupName, list: [{ Document, TestRecord }] }。
 *
 * .chlsj 每个元素是一个事务：
 *   { method, scheme, host, port, actualPort, path, query, protocolVersion, tunnel, times: { start, ... },
 *     request:  { mimeType, charset, contentEncoding, header: { firstLine, headers: [{ name, value }] }, body: { text | encoded+encoding, charset } },
 *     response: { status, ...同上 } }
 *
 * 所有辅助函数都在闭包内，不会和 Charles.js / CharlesNew.js 的同名全局函数冲突，
 * 仅暴露 parseCharlesJsonSession / charlesJsonSessionToDocuments / CHARLES_JSON_SESSION_FILE。
 */
(function (global) {
  var CHARLES_JSON_SESSION_FILE = 'Charles_apijson_session.chlsj'

  function decodeUtf8(bytes) {
    if (bytes == null) {
      return ''
    }
    if (typeof bytes === 'string') {
      return bytes
    }
    if (!(bytes instanceof Uint8Array)) {
      return ''
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(bytes)
    }
    var out = []
    var i = 0
    var n = bytes.length
    while (i < n) {
      var c = bytes[i++]
      var cp
      if (c < 0x80) {
        cp = c
      } else if ((c & 0xE0) === 0xC0) {
        cp = ((c & 0x1F) << 6) | (bytes[i++] & 0x3F)
      } else if ((c & 0xF0) === 0xE0) {
        cp = ((c & 0x0F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F)
      } else {
        cp = ((c & 0x07) << 18) | ((bytes[i++] & 0x3F) << 12) | ((bytes[i++] & 0x3F) << 6) | (bytes[i++] & 0x3F)
      }
      if (cp > 0xFFFF) {
        cp -= 0x10000
        out.push(String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF)))
      } else {
        out.push(String.fromCharCode(cp))
      }
    }
    return out.join('')
  }

  function base64ToBytes(text) {
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    var clean = String(text).replace(/[^A-Za-z0-9+\/]/g, '')
    var out = new Uint8Array(Math.floor(clean.length * 3 / 4))
    var o = 0
    var buf = 0
    var bits = 0
    for (var i = 0; i < clean.length; i++) {
      buf = (buf << 6) | chars.indexOf(clean.charAt(i))
      bits += 6
      if (bits >= 8) {
        bits -= 8
        out[o++] = (buf >> bits) & 0xFF
      }
    }
    return out.subarray(0, o)
  }

  // Windows-1252 在 0x80-0x9F 的字符 → 原字节
  var CP1252_REVERSE = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
    0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98,
    0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
  }

  /**
   * Charles 导出 JSON 时，没声明 charset 的响应（如 application/json）会按 Latin-1 解码，UTF-8 中文变成 "æ bug è¯·å…"。
   * 把每个字符还原成原字节，若恰好是一段合法 UTF-8 就换回正确文本；不是就原样返回（真正的 Latin-1 文本不受影响）。
   */
  function fixLatin1Mojibake(text) {
    if (typeof text !== 'string' || typeof TextDecoder === 'undefined' || !/[\u0080-\u00FF]/.test(text)) {
      return text
    }
    var bytes = new Uint8Array(text.length)
    for (var i = 0; i < text.length; i++) {
      var c = text.charCodeAt(i)
      if (c > 0xFF) {
        c = CP1252_REVERSE[c]
        if (c == null) {
          return text
        }
      }
      bytes[i] = c
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch (e) {
      return text
    }
  }

  /** 字节转文本：UTF-16 BOM → 合法 UTF-8 → 声明的 charset → GB18030 → 宽松 UTF-8 */
  function bytesToText(bytes, charset) {
    if (typeof TextDecoder === 'undefined') {
      return decodeUtf8(bytes)
    }
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
      return new TextDecoder('utf-16le').decode(bytes)
    }
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
      return new TextDecoder('utf-16be').decode(bytes)
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch (e) { }
    var candidates = []
    if (charset && charset !== 'utf-8' && charset !== 'utf8') {
      candidates.push(charset)
    }
    candidates.push('gb18030')
    for (var i = 0; i < candidates.length; i++) {
      try {
        return new TextDecoder(candidates[i]).decode(bytes)
      } catch (e) { }
    }
    return new TextDecoder('utf-8').decode(bytes)
  }

  function toText(buffer) {
    if (typeof buffer === 'string') {
      return buffer
    }
    var bytes = buffer instanceof Uint8Array ? buffer
        : (buffer && buffer.buffer instanceof ArrayBuffer && buffer.byteLength != null
            ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : new Uint8Array(buffer))
    return decodeUtf8(bytes)
  }

  function headerPairs(header) {
    var list = header && Array.isArray(header.headers) ? header.headers : []
    var pairs = []
    for (var i = 0; i < list.length; i++) {
      pairs.push({
        name: list[i].name == null ? '' : String(list[i].name),
        value: list[i].value == null ? '' : fixLatin1Mojibake(String(list[i].value))
      })
    }
    return pairs
  }

  function getHeader(pairs, name) {
    for (var i = 0; i < pairs.length; i++) {
      if (String(pairs[i].name).toLowerCase() === name) {
        return String(pairs[i].value || '')
      }
    }
    return ''
  }

  /**
   * body 优先级：text（Charles 已解码）> decoded > encoded（base64）。
   * text 可能是 Charles 按 Latin-1 误解码的 UTF-8，会自动还原；
   * encoded 是原始字节，按 charset / UTF-8 / GB18030 解码，gzip 等压缩态无法在这里解压，返回空而不是乱码。
   */
  function readBody(part, headers) {
    var body = part && part.body
    if (body == null) {
      return ''
    }
    if (typeof body === 'string') {
      return fixLatin1Mojibake(body)
    }
    if (typeof body.text === 'string') {
      return fixLatin1Mojibake(body.text)
    }
    if (typeof body.decoded === 'string') {
      return fixLatin1Mojibake(body.decoded)
    }
    if (typeof body.encoded === 'string') {
      if (body.encoding !== 'base64') {
        return fixLatin1Mojibake(body.encoded)
      }
      var bytes = base64ToBytes(body.encoded)
      var encoding = String((part && part.contentEncoding) || getHeader(headers || [], 'content-encoding')).toLowerCase()
      if ((bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) || /gzip|deflate|br|zstd/.test(encoding) && !isTextBytes(bytes)) {
        return ''
      }
      var m = /charset\s*=\s*["']?([\w\-:.]+)/i.exec(getHeader(headers || [], 'content-type'))
      return bytesToText(bytes, m ? m[1].toLowerCase() : String(body.charset || part.charset || '').toLowerCase())
    }
    return ''
  }

  function isTextBytes(bytes) {
    var n = Math.min(bytes.length, 256)
    for (var i = 0; i < n; i++) {
      var b = bytes[i]
      if (b < 0x20 && b !== 0x09 && b !== 0x0A && b !== 0x0D) {
        return false
      }
    }
    return true
  }

  function parseTime(times) {
    if (!times) {
      return 0
    }
    var candidates = [times.start, times.requestBegin, times.requestComplete, times.responseBegin, times.end]
    for (var i = 0; i < candidates.length; i++) {
      var v = candidates[i]
      if (typeof v === 'number') {
        return v
      }
      if (typeof v === 'string') {
        var ms = Date.parse(v)
        if (!isNaN(ms)) {
          return ms
        }
      }
    }
    return 0
  }

  function transactionToCall(tx, index) {
    var req = tx.request || {}
    var res = tx.response || {}
    var requestLine = (req.header && req.header.firstLine) || ''
    var responseLine = (res.header && res.header.firstLine) || ''

    var method = tx.method || ''
    var target = (tx.path || '/') + (tx.query ? '?' + tx.query : '')
    if (!tx.path && typeof requestLine === 'string' && requestLine) {
      var parts = requestLine.trim().split(/\s+/)
      if (parts.length >= 2) {
        method = method || parts[0]
        target = parts[1]
      }
    }
    var status = typeof res.status === 'number' ? res.status : 0
    if (!status) {
      var m = String(responseLine).match(/HTTP\/\d+(?:\.\d+)?\s+(\d{3})/)
      status = m ? parseInt(m[1], 10) : 0
    }
    return {
      index: index,
      time: parseTime(tx.times),
      method: String(method || '').toUpperCase(),
      target: target,
      protocol: tx.scheme || 'http',
      host: tx.host || '',
      port: tx.actualPort || tx.port || 0,
      requestLine: requestLine,
      responseLine: responseLine,
      status: status,
      requestHeaders: headerPairs(req.header),
      responseHeaders: headerPairs(res.header),
      requestBody: readBody(req, headerPairs(req.header)),
      responseBody: readBody(res, headerPairs(res.header))
    }
  }

  /** 解析 .chlsj（JSON 文本 / ArrayBuffer / Uint8Array / 已解析的数组）为调用列表 */
  function parseCharlesJsonSession(input) {
    var json = input
    if (typeof input === 'string' || !Array.isArray(input) && (input instanceof ArrayBuffer || ArrayBuffer.isView(input))) {
      try {
        json = JSON.parse(toText(input).replace(/^\uFEFF/, ''))
      } catch (e) {
        throw new Error('不是有效的 Charles .chlsj（JSON）会话文件：' + (e && e.message ? e.message : e))
      }
    }
    var arr = Array.isArray(json) ? json : (json && Array.isArray(json.transactions) ? json.transactions : null)
    if (arr == null) {
      throw new Error('不是有效的 Charles .chlsj 会话文件：根节点应为事务数组')
    }
    var calls = []
    for (var i = 0; i < arr.length; i++) {
      if (arr[i] && typeof arr[i] === 'object') {
        calls.push(transactionToCall(arr[i], i))
      }
    }
    return calls
  }

  // ---------------------------------------------------------------- calls → Document + TestRecord（与 Charles.js 保持一致）

  function splitHttpTarget(target) {
    target = target || '/'
    var hash = ''
    var query = ''
    var hashAt = target.indexOf('#')
    if (hashAt >= 0) {
      hash = target.substring(hashAt + 1)
      target = target.substring(0, hashAt)
    }
    var queryAt = target.indexOf('?')
    if (queryAt >= 0) {
      query = target.substring(queryAt + 1)
      target = target.substring(0, queryAt)
    }
    if (target.length > 1 && target.charAt(target.length - 1) === '/') {
      target = target.substring(0, target.length - 1)
    }
    if (!target || target.charAt(0) !== '/') {
      target = '/' + (target || '')
    }
    return { path: target, query: query, hash: hash }
  }

  function charlesBaseUrl(call) {
    var protocol = call.protocol || 'http'
    var port = parseInt(call.port, 10) || 0
    var omit = !port || (protocol === 'http' && port === 80) || (protocol === 'https' && port === 443)
    return protocol + '://' + call.host + (omit ? '' : ':' + port)
  }

  function charlesHeaderText(pairs) {
    var skip = {
      'content-length': true,
      'accept-encoding': true,
      'connection': true,
      'keep-alive': true
    }
    var lines = []
    for (var i = 0; i < pairs.length; i++) {
      var name = pairs[i].name
      var value = pairs[i].value
      if (!name || value == null || value === '') {
        continue
      }
      if (skip[String(name).toLowerCase()]) {
        continue
      }
      lines.push(name + ': ' + value)
    }
    return lines.join('\n')
  }

  function charlesRequestType(call) {
    var contentType = getHeader(call.requestHeaders, 'content-type').toLowerCase()
    if (contentType.indexOf('json') >= 0 || contentType.indexOf('grpc') >= 0) {
      return 'JSON'
    }
    if (contentType.indexOf('multipart/form-data') >= 0) {
      return 'DATA'
    }
    if (contentType.indexOf('application/x-www-form-urlencoded') >= 0) {
      return 'FORM'
    }
    var method = call.method
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return 'PARAM'
    }
    return 'JSON'
  }

  function charlesOperation(path) {
    var name = String(path || '').split('?')[0].replace(/^\/+/, '').toLowerCase()
    if (/^(insert|post|add|pub|write)/.test(name)) return 'INSERT'
    if (/^(update|edit|put|patch|mutate|mod)/.test(name)) return 'UPDATE'
    if (/^(del|remove|rmv|clear|clean|release)/.test(name)) return 'DELETE'
    if (/^(get|find|query|list|search|select|read|retrieve|fetch)/.test(name)) return 'SELECT'
    return null
  }

  function charlesFormatTime(ms) {
    var date = new Date(ms)
    function fill(n) {
      return (n < 10 ? '0' : '') + n
    }
    return date.getFullYear() + '-' + fill(date.getMonth() + 1) + '-' + fill(date.getDate())
        + ' ' + fill(date.getHours()) + ':' + fill(date.getMinutes()) + ':' + fill(date.getSeconds())
  }

  function charlesRequestTag(body, type) {
    if (type !== 'JSON' || !body) {
      return null
    }
    try {
      var obj = JSON.parse(body)
      return obj && typeof obj.tag === 'string' ? obj.tag : null
    } catch (e) {
      return null
    }
  }

  /**
   * 按 start 时间升序提取接口，生成 Document + TestRecord。
   * response 不在 Document 表里，放在关联的 TestRecord，供场景用例上传对比。
   */
  function charlesJsonSessionToDocuments(buffer, ctx) {
    ctx = ctx || {}
    var calls = parseCharlesJsonSession(buffer).filter(function (call) {
      return call.method && [null, '', 'CONNECT', 'OPTIONS', 'TRACE'].indexOf(call.method) < 0 && call.target && call.responseBody
    })

    calls.sort(function (a, b) {
      if (a.time !== b.time) {
        return a.time < b.time ? -1 : 1
      }
      return a.index - b.index
    })
    var hostLabel = calls.length > 0 ? calls[0].host : 'session'
    var groupName = ctx.groupName || ('Charles ' + hostLabel)
    if (groupName.length > 45) {
      groupName = groupName.substring(0, 45)
    }
    var project = /apijson/i.test(hostLabel) ? 'APIJSON' : (ctx.project || 'APIJSON')
    var userId = ctx.userId || 0
    var testAccountId = ctx.testAccountId || 0
    var list = []
    for (var i = 0; i < calls.length; i++) {
      var call = calls[i]
      var target = splitHttpTarget(call.target)
      var url = target.path + (target.query ? '?' + target.query : '') + (target.hash ? '#' + target.hash : '')
      if (url.length > 250) {
        url = url.substring(0, 250)
      }
      var type = charlesRequestType(call)
      var tag = charlesRequestTag(call.requestBody, type)
      var name = (i + 1) + '. ' + call.method + ' ' + target.path + (tag ? ' ' + tag : '')
      if (name.length > 100) {
        name = name.substring(0, 100)
      }
      var request = call.requestBody || ''
      list.push({
        Document: {
          deleted: 0,
          debug: 0,
          from: 2,
          userId: userId,
          project: project,
          testAccountId: testAccountId,
          version: 3,
          tagList: tag ? [tag] : null,
          group: groupName,
          name: name,
          operation: charlesOperation(target.path),
          method: call.method,
          type: type,
          url: url,
          request: request,
          apijson: type === 'JSON' ? request : null,
          sqlauto: null,
          standard: null,
          header: charlesHeaderText(call.requestHeaders),
          date: charlesFormatTime(call.time || Date.now()),
          path: null,
          deleteTime: null,
          deleterId: 0,
          detail: String(call.requestLine || '').trim() + ' -> ' + String(call.responseLine || '').trim()
        },
        TestRecord: {
          userId: userId,
          testAccountId: testAccountId,
          host: charlesBaseUrl(call),
          response: call.responseBody,
          header: charlesHeaderText(call.responseHeaders),
          status: call.status || 200
        }
      })
    }
    return { groupName: groupName, list: list }
  }

  global.CHARLES_JSON_SESSION_FILE = CHARLES_JSON_SESSION_FILE
  global.parseCharlesJsonSession = parseCharlesJsonSession
  global.charlesJsonSessionToDocuments = charlesJsonSessionToDocuments

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseCharlesJsonSession: parseCharlesJsonSession,
      charlesJsonSessionToDocuments: charlesJsonSessionToDocuments,
      CHARLES_JSON_SESSION_FILE: CHARLES_JSON_SESSION_FILE
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this))
