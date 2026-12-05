/**
 * 解析 Chrome / Charles / Firefox / Fiddler 等导出的 .har（HTTP Archive 1.2，UTF-8 JSON）并转成 APIAuto Document + TestRecord 记录，
 * 输出格式与 Charles.js 的 charlesSessionToDocuments 完全一致：{ groupName, list: [{ Document, TestRecord }] }
 * （额外多一个 skippedNoResponse：命中接口但 HAR 里没有响应体而被跳过的条数，方便界面提示）。
 *
 * HAR 结构：{ log: { creator, entries: [{ startedDateTime, time,
 *   request:  { method, url, httpVersion, headers: [{name,value}], queryString, postData: { mimeType, text | params } },
 *   response: { status, statusText, httpVersion, headers, content: { size, mimeType, text, encoding } },
 *   _resourceType (仅 Chrome: xhr / fetch / document / script / image / preflight ...) }] } }
 *
 * 注意：Chrome 的 "Save all as HAR" 在响应体没缓存时 content 里没有 text，这类请求没有响应可对比，会被跳过；
 * 需要在 DevTools 里用 "Save all as HAR with content"，并且保证 Network 面板里仍能看到响应体。
 *
 * 所有辅助函数都在闭包内，仅暴露 parseHarSession / harSessionToDocuments / HAR_SESSION_FILE。
 */
(function (global) {
  var HAR_SESSION_FILE = 'apijson_session.har'

  // ---------------------------------------------------------------- 文本/编码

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

  // Windows-1252 在 0x80-0x9F 的字符 → 原字节
  var CP1252_REVERSE = {
    0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87,
    0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A, 0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91,
    0x2019: 0x92, 0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02DC: 0x98,
    0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C, 0x017E: 0x9E, 0x0178: 0x9F
  }

  /**
   * 部分抓包工具导出 HAR 时，没声明 charset 的响应会按 Latin-1 解码，UTF-8 中文变成 "æ bug è¯·å…"。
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

  function toText(buffer) {
    if (typeof buffer === 'string') {
      return buffer
    }
    var bytes = buffer instanceof Uint8Array ? buffer
        : (buffer && buffer.buffer instanceof ArrayBuffer && buffer.byteLength != null
            ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : new Uint8Array(buffer))
    return decodeUtf8(bytes)
  }

  // ---------------------------------------------------------------- HAR → calls

  function headerPairs(list) {
    var pairs = []
    list = Array.isArray(list) ? list : []
    for (var i = 0; i < list.length; i++) {
      var name = list[i] && list[i].name != null ? String(list[i].name) : ''
      if (!name || name.charAt(0) === ':') { // HTTP/2 伪头部（:authority 等）不是真正的 Header
        continue
      }
      pairs.push({ name: name, value: list[i].value == null ? '' : fixLatin1Mojibake(String(list[i].value)) })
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

  function charsetOf(contentType) {
    var m = /charset\s*=\s*["']?([\w\-:.]+)/i.exec(String(contentType || ''))
    return m ? m[1].toLowerCase() : ''
  }

  /** 拆 URL：协议、主机、端口、path+query+hash（不依赖 URL 类） */
  function splitUrl(url) {
    var m = /^([a-zA-Z][\w+.\-]*):\/\/(?:[^\/?#@]*@)?(\[[^\]]+\]|[^\/?#:]*)(?::(\d+))?([^]*)$/.exec(String(url || ''))
    if (!m) {
      return { protocol: 'http', host: '', port: 0, target: String(url || '/') || '/' }
    }
    var protocol = m[1].toLowerCase()
    var port = m[3] ? parseInt(m[3], 10) : (protocol === 'https' || protocol === 'wss' ? 443 : 80)
    var target = m[4] || '/'
    if (target.charAt(0) !== '/') {
      target = '/' + target
    }
    return { protocol: protocol === 'wss' ? 'https' : (protocol === 'ws' ? 'http' : protocol), host: m[2], port: port, target: target }
  }

  /** 响应体：text（已解码）> base64 content。二进制（图片、字体等）返回空串，避免把乱码存进库里 */
  function readResponseBody(content, headers) {
    if (content == null) {
      return ''
    }
    var text = content.text
    if (typeof text !== 'string' || text === '') {
      return ''
    }
    if (content.encoding === 'base64') {
      var bytes = base64ToBytes(text)
      if (!isTextBytes(bytes)) {
        return ''
      }
      return bytesToText(bytes, charsetOf(content.mimeType) || charsetOf(getHeader(headers, 'content-type')))
    }
    return fixLatin1Mojibake(text)
  }

  function readRequestBody(postData) {
    if (postData == null) {
      return ''
    }
    if (typeof postData.text === 'string' && postData.text !== '') {
      return fixLatin1Mojibake(postData.text)
    }
    if (Array.isArray(postData.params) && postData.params.length > 0) {
      var parts = []
      for (var i = 0; i < postData.params.length; i++) {
        var p = postData.params[i] || {}
        parts.push(encodeURIComponent(p.name == null ? '' : p.name) + '=' + encodeURIComponent(p.value == null ? '' : p.value))
      }
      return parts.join('&')
    }
    return ''
  }

  function parseTime(entry) {
    var ms = Date.parse(entry.startedDateTime)
    return isNaN(ms) ? 0 : ms
  }

  function entryToCall(entry, index) {
    var req = entry.request || {}
    var res = entry.response || {}
    var url = splitUrl(req.url)
    var requestHeaders = headerPairs(req.headers)
    var responseHeaders = headerPairs(res.headers)
    var status = typeof res.status === 'number' ? res.status : parseInt(res.status, 10) || 0
    var reqVersion = req.httpVersion || 'HTTP/1.1'
    var resVersion = res.httpVersion || reqVersion
    var method = String(req.method || '').toUpperCase()
    return {
      index: index,
      time: parseTime(entry),
      method: method,
      target: url.target,
      protocol: url.protocol,
      host: url.host,
      port: url.port,
      requestLine: method + ' ' + url.target + ' ' + reqVersion,
      responseLine: status ? (resVersion + ' ' + status + (res.statusText ? ' ' + res.statusText : '')) : '',
      status: status,
      requestHeaders: requestHeaders,
      responseHeaders: responseHeaders,
      requestMimeType: String((req.postData && req.postData.mimeType) || '').toLowerCase(),
      resourceType: entry._resourceType ? String(entry._resourceType).toLowerCase() : '',
      requestBody: readRequestBody(req.postData),
      responseBody: readResponseBody(res.content, responseHeaders)
    }
  }

  /** 解析 .har（JSON 文本 / ArrayBuffer / Uint8Array / 已解析的对象）为调用列表 */
  function parseHarSession(input) {
    var json = input
    if (typeof input === 'string' || (input != null && (input instanceof ArrayBuffer || ArrayBuffer.isView(input)))) {
      try {
        json = JSON.parse(toText(input).replace(/^\uFEFF/, ''))
      } catch (e) {
        throw new Error('不是有效的 HAR（JSON）文件：' + (e && e.message ? e.message : e))
      }
    }
    var entries = json && json.log && Array.isArray(json.log.entries) ? json.log.entries : (json && Array.isArray(json.entries) ? json.entries : null)
    if (entries == null) {
      throw new Error('不是有效的 HAR 文件：缺少 log.entries')
    }
    var calls = []
    for (var i = 0; i < entries.length; i++) {
      if (entries[i] && typeof entries[i] === 'object') {
        calls.push(entryToCall(entries[i], i))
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
    var contentType = (getHeader(call.requestHeaders, 'content-type') || call.requestMimeType || '').toLowerCase()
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
   * 按 startedDateTime 升序提取接口，生成 Document + TestRecord。
   * response 不在 Document 表里，放在关联的 TestRecord，供场景用例上传对比。
   * Chrome 的 HAR 带 _resourceType，只保留 xhr / fetch，过滤掉 js / css / 图片 / 文档等静态资源。
   */
  function harSessionToDocuments(buffer, ctx) {
    ctx = ctx || {}
    var skippedNoResponse = 0
    var calls = parseHarSession(buffer).filter(function (call) {
      var ok = call.method && [null, '', 'CONNECT', 'OPTIONS', 'TRACE'].indexOf(call.method) < 0 && call.target
          && (call.resourceType === '' || call.resourceType === 'xhr' || call.resourceType === 'fetch')
      if (ok && !call.responseBody) {
        skippedNoResponse++
      }
      return ok && call.responseBody
    })

    calls.sort(function (a, b) {
      if (a.time !== b.time) {
        return a.time < b.time ? -1 : 1
      }
      return a.index - b.index
    })
    var hostLabel = calls.length > 0 ? calls[0].host : 'session'
    var groupName = ctx.groupName || ('HAR ' + hostLabel)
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
    return { groupName: groupName, list: list, skippedNoResponse: skippedNoResponse }
  }

  global.HAR_SESSION_FILE = HAR_SESSION_FILE
  global.parseHarSession = parseHarSession
  global.harSessionToDocuments = harSessionToDocuments

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      parseHarSession: parseHarSession,
      harSessionToDocuments: harSessionToDocuments,
      HAR_SESSION_FILE: HAR_SESSION_FILE
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this))
