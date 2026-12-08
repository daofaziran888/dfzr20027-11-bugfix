/**
 * /desk 现场观察页控制器：
 *  - 恢复面板渲染（冲突版本 / 合并 / 确认 / 移交 / 覆盖定位）
 *  - 表单回显始终来自持久化状态，修复「回显仍是旧笔记」
 *  - 离开前台（input 防抖 + visibilitychange + pagehide）按稳定片段保存，
 *    保留原时点与作者；自有窗口键 + 信封并集合并，旧窗快照无法覆盖新内容
 *  - 确认记录幂等写入 IndexedDB 本机日志，并镜像到 Vue 本地数据层，
 *    使 /patrol 巡检记录与 /draft、CSV 导出看到同一批真实事实
 */
import { $, notify, action, list } from './client.js'
import {
  SCHEMA,
  ENVELOPE_KEY,
  WINDOW_KEY_PREFIX,
  LEGACY_DRAFT_KEY,
  VUE_ENTRIES_KEY,
  IDB_NAME,
  IDB_STORE,
  CHANNEL_EVENT,
  CHANNELS,
  PIECE_KIND,
  PIECE_STATE,
  RecoveryError,
  uid,
  isoNow,
  formatDateTime,
  normalizePointCode,
  parseEnvelope,
  emptyEnvelope,
  createObservation,
  createPiece,
  upsertPiece,
  mergeVersions,
  confirmRound,
  handOffPiece,
  resumeHandoff,
  mergeEnvelopes,
  ingestWindowDrafts,
  buildRecoveryView,
  recordLegacyOverwrite,
  locateIncident as locateIncidentCore,
  toDateTimeLocalValue,
  datetimeLocalToISO,
  createP12Fixture,
  P12_SCENARIO,
} from './recovery-core.js'

/* ---------------- 窗口身份 / 渠道 ---------------- */

function detectChannel() {
  const params = new URLSearchParams(location.search)
  const forced = params.get('channel')
  if (forced === CHANNELS.ICON || forced === CHANNELS.WEB || forced === CHANNELS.MANUAL) return forced
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    window.navigator.standalone === true
  return standalone ? CHANNELS.ICON : CHANNELS.WEB
}

const channel = detectChannel()
const windowId = (() => {
  try {
    let id = sessionStorage.getItem('fn:window-id')
    if (!id) {
      id = uid('win')
      sessionStorage.setItem('fn:window-id', id)
    }
    return id
  } catch {
    return uid('win')
  }
})()

/* ---------------- localStorage 恢复信封（并集合并） ---------------- */

function readEnvelope() {
  try {
    return parseEnvelope(localStorage.getItem(ENVELOPE_KEY))
  } catch {
    return emptyEnvelope()
  }
}

function writeEnvelope(raw) {
  localStorage.setItem(ENVELOPE_KEY, JSON.stringify(raw))
}

/** 提交前再读一次磁盘并做并集合并：任何旧快照都不能删掉其他窗口的新片段。 */
function commitEnvelope(next) {
  const latest = readEnvelope()
  const merged = mergeEnvelopes(latest, next)
  writeEnvelope(merged)
  return merged
}

function mutateObservation(observationId, fn) {
  const env = readEnvelope()
  let obs = env.observations[observationId]
  if (!obs) {
    obs = createObservation({ observationId })
    env.observations[observationId] = obs
  }
  fn(obs)
  const merged = commitEnvelope(env)
  return merged.observations[observationId]
}

/** 在最新信封的内存副本上跑状态机变更，但暂不落盘（确认动作要先写 IndexedDB）。 */
function prepareObservation(observationId, fn) {
  const env = readEnvelope()
  let obs = env.observations[observationId]
  if (!obs) {
    obs = createObservation({ observationId })
    env.observations[observationId] = obs
  }
  const out = fn(obs)
  return { env, obs, out }
}

/**
 * 确认类动作的落盘顺序：先把确认记录写进 IndexedDB 本机日志（事实源），
 * 成功后才提交恢复信封并镜像 Vue 数据层。IDB 失败时信封保持旧态，
 * 恢复面板绝不会显示「已确认/已同步」却没有真实日志。
 */
async function commitConfirmation(env, record) {
  await idbPut(record)
  mirrorConfirmedToVue(record)
  commitEnvelope(env)
  state.envelope = readEnvelope()
}

function allWindowDrafts() {
  const drafts = []
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (!key || !key.startsWith(WINDOW_KEY_PREFIX)) continue
      try {
        drafts.push(JSON.parse(localStorage.getItem(key) || 'null'))
      } catch {
        /* 忽略损坏的窗口键 */
      }
    }
  } catch {
    /* localStorage 不可用时由上层报错 */
  }
  return drafts.filter(Boolean)
}

function writeWindowDraft(observationId, piece) {
  try {
    localStorage.setItem(
      WINDOW_KEY_PREFIX + windowId,
      JSON.stringify({ windowId, channel, observationId, piece, savedAt: isoNow() }),
    )
  } catch (err) {
    notify('草稿写入本机失败，请检查存储空间', true)
    throw err
  }
}

function clearWindowDraft() {
  try {
    localStorage.removeItem(WINDOW_KEY_PREFIX + windowId)
  } catch {
    /* ignore */
  }
}

/* ---------------- IndexedDB 本机日志（已确认记录） ---------------- */

let dbPromise = null
function openLogDB() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('本机日志存储不可用'))
  })
  return dbPromise
}

async function idbPut(record) {
  const db = await openLogDB()
  await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).put(record)
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error || new Error('本机日志写入被中止'))
    tx.onerror = () => reject(tx.error || new Error('本机日志写入失败'))
  })
}

async function idbAll() {
  const db = await openLogDB()
  return new Promise((resolve, reject) => {
    const request = db.transaction(IDB_STORE).objectStore(IDB_STORE).getAll()
    request.onsuccess = () =>
      resolve((request.result || []).sort((a, b) => String(b.created || '').localeCompare(String(a.created || ''))))
    request.onerror = () => reject(request.error)
  })
}

async function idbClear() {
  const db = await openLogDB()
  await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite')
    tx.objectStore(IDB_STORE).clear()
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}

/* ---------------- 镜像到 Vue 本地数据层（/patrol、/draft、导出） ---------------- */

function nextNumericId(rows) {
  return Math.max(0, ...rows.map((r) => Number(r.id) || 0)) + 1
}

function fnMarker(row, key) {
  return row && typeof row === 'object' && row[key]
}

function mirrorConfirmedToVue(record) {
  try {
    const raw = localStorage.getItem(VUE_ENTRIES_KEY)
    const db = raw ? JSON.parse(raw) : {}
    if (!db || typeof db !== 'object') return
    db.patrol = Array.isArray(db.patrol) ? db.patrol : []
    const date = String(record.observedAt || record.confirmedAt || '').slice(0, 10)
    const allText = (record.note || '') + ' ' + (record.sources || []).map((s) => s.note || '').join(' ')
    const abnormal = /锈蚀|卡滞|缺损|损坏|停机|渗漏|坍塌|故障|异常/.test(allText)
    const defectMatch = allText.match(/[^。；\n]*(?:锈蚀|卡滞|缺损|损坏|停机|故障)[^。；\n]*/)
    const facts = (record.sources || [])
      .map((s) => `${s.title}：${String(s.note || '').replace(/\s+/g, ' ').slice(0, 60)}`)
      .join('；')
    const row = {
      id: nextNumericId(db.patrol),
      status: '已确认',
      pending: false,
      abnormal,
      点位编号: record.site || record.pointCode || '西闸 P12',
      检查日期: date,
      检查员: record.author || '未署名',
      装备状态: `已确认${record.title}（${record.sources?.length || 1}个版本合并/确认）`,
      缺损登记: defectMatch ? defectMatch[0].trim().slice(0, 120) : '无',
      现场照片: '',
      备注:
        `【离线恢复确认】${record.title}\n${record.note}\n` +
        `确认键：${record.confirmKey}；原时点：${formatDateTime(record.originalCreatedAt)}；` +
        `现场时间：${formatDateTime(record.observedAt)}；来源：${(record.sources || [])
          .map((s) => `${s.sourceLabel}/${s.title}`)
          .join('、')}。事实摘要：${facts}`,
      _fnConfirmKey: record.confirmKey,
    }
    const idx = db.patrol.findIndex((r) => fnMarker(r, '_fnConfirmKey') && r._fnConfirmKey === record.confirmKey)
    if (idx >= 0) {
      row.id = db.patrol[idx].id
      db.patrol[idx] = row
    } else {
      db.patrol.push(row)
    }

    // 若该确认来自曾移交的补记片段，把 Vue draft 镜像行同步为已确认/已同步。
    const pieceIds = record.componentPieceIds || []
    db.draft = Array.isArray(db.draft) ? db.draft : []
    for (const drow of db.draft) {
      if (drow._fnPieceId && pieceIds.includes(drow._fnPieceId)) {
        drow.status = '已确认'
        drow.pending = false
        drow['是否同步'] = '是'
        drow['备注'] = `${drow['备注'] || ''}；已于 ${date} 随恢复复查确认入巡检记录（${record.confirmKey}）`
      }
    }
    localStorage.setItem(VUE_ENTRIES_KEY, JSON.stringify(db))
  } catch (err) {
    console.warn('[field-recovery] 镜像巡检记录失败', err)
  }
}

function mirrorHandoffToVue(obs, piece, handoff) {
  try {
    const raw = localStorage.getItem(VUE_ENTRIES_KEY)
    const db = raw ? JSON.parse(raw) : {}
    if (!db || typeof db !== 'object') return
    db.draft = Array.isArray(db.draft) ? db.draft : []
    const bytes = new TextEncoder().encode(piece.note || '').length
    const row = {
      id: nextNumericId(db.draft),
      status: '待确认',
      pending: true,
      abnormal: /锈蚀|卡滞|缺损|损坏|停机|故障/.test(piece.note || ''),
      点位编号: obs.siteLabel || obs.pointCode,
      创建时间: formatDateTime(piece.createdAt),
      数据内容: piece.note,
      是否同步: '否',
      文件大小: `${(bytes / 1024).toFixed(1)}KB`,
      最后修改: formatDateTime(piece.savedAt),
      备注: `关联原观察 ${obs.observationId}（${obs.siteLabel || obs.pointCode}）；${piece.title}，已交${handoff.dutyOfficer}作为关联材料续办；恢复片段 ${piece.id}`,
      _fnPieceId: piece.id,
      _fnObservationId: obs.observationId,
    }
    const idx = db.draft.findIndex((r) => r._fnPieceId === piece.id)
    if (idx >= 0) {
      row.id = db.draft[idx].id
      db.draft[idx] = { ...db.draft[idx], ...row }
    } else {
      db.draft.push(row)
    }
    localStorage.setItem(VUE_ENTRIES_KEY, JSON.stringify(db))
  } catch (err) {
    console.warn('[field-recovery] 镜像补记失败', err)
  }
}

function removeVueMirror() {
  try {
    const raw = localStorage.getItem(VUE_ENTRIES_KEY)
    if (!raw) return
    const db = JSON.parse(raw)
    if (Array.isArray(db.patrol)) db.patrol = db.patrol.filter((r) => !r._fnConfirmKey)
    if (Array.isArray(db.draft)) db.draft = db.draft.filter((r) => !r._fnPieceId)
    localStorage.setItem(VUE_ENTRIES_KEY, JSON.stringify(db))
  } catch {
    /* ignore */
  }
}

/* ---------------- UI 状态 ---------------- */

const state = {
  envelope: emptyEnvelope(),
  selectedId: null,
  editor: { observationId: null, pieceId: null, kind: PIECE_KIND.NOTE, title: '', geo: null, dirty: false },
  saveTimer: null,
  refreshTimer: null,
  echoStale: false,
}

const $id = (id) => document.getElementById(id)

function currentObs() {
  return state.envelope.observations[state.selectedId] || null
}

function esc(text) {
  return String(text ?? '')
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key.startsWith('data-') || key === 'testid') node.setAttribute(key === 'testid' ? 'data-testid' : key, String(value))
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
    else if (key === 'attrs') for (const [k, v] of Object.entries(value)) node.setAttribute(k, v)
    else node.setAttribute(key, String(value))
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

function badge(text, kind = 'muted') {
  return el('span', { class: `badge badge-${kind}`, text })
}

/* ---------------- 表单回显 ---------------- */

function populateFormFromPiece(piece, obs) {
  $('site').value = obs?.siteLabel || obs?.pointCode || $('site').value
  $('note').value = piece?.note || ''
  $('author').value = piece?.author || obs?.author || ''
  state.editor.pieceId = piece?.id || null
  state.editor.kind = piece?.kind || PIECE_KIND.NOTE
  state.editor.title = piece?.title || ''
  state.editor.geo = piece?.geo || null
  $('observed-at').value = toDateTimeLocalValue(piece?.observedAt || obs?.createdAt)
  state.editor.dirty = false
  renderLocation()
  state.echoStale = false
  updateEchoNotice()
}

function renderLocation() {
  const point = state.editor.geo
  $('location').textContent = point
    ? `${Number(point.lat).toFixed(5)}, ${Number(point.lon).toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : '尚未定位'
}

function updateEchoNotice() {
  const notice = $('echo-notice')
  if (!notice) return
  if (state.echoStale) {
    notice.hidden = false
    notice.textContent = '另一窗口刚保存了新版本，当前回显可能不是最新；点「应用最新回显」核对。'
  } else {
    notice.hidden = true
    notice.textContent = ''
  }
}

function applyLatestEcho() {
  const obs = currentObs()
  if (!obs) return
  const view = buildRecoveryView(obs)
  const piece = obs.pieces.find((p) => p.id === view.echo.pieceId) || null
  populateFormFromPiece(piece || { note: view.echo.note, author: view.echo.author, observedAt: view.echo.observedAt }, obs)
  notify('已按本机最新记录刷新现场观察回显')
}

/* ---------------- 保存当前表单（片段化、可合并） ---------------- */

function buildPieceInputFromForm() {
  const obs = currentObs()
  if (!obs) return null
  const observedRaw = $('observed-at').value
  return {
    id: state.editor.pieceId || undefined,
    observationId: obs.observationId,
    pointCode: obs.pointCode,
    kind: state.editor.kind || PIECE_KIND.NOTE,
    title: state.editor.title || '',
    note: $('note').value,
    author: $('author').value.trim(),
    source: channel,
    windowId,
    observedAt: datetimeLocalToISO(observedRaw),
    geo: state.editor.geo,
    baseRevision: obs.revision,
  }
}

/** 表单尚未绑定原观察时（全新填写），按点位字段惰性创建一个观察上下文。 */
function ensureEditorObservation() {
  let obs = currentObs()
  if (obs) return obs
  const id = uid('obs')
  const site = $('site').value.trim()
  const author = $('author').value.trim()
  mutateObservation(id, (o) => {
    Object.assign(
      o,
      createObservation({
        observationId: id,
        siteLabel: site || '未命名点位',
        pointCode: normalizePointCode(site),
        author,
      }),
    )
  })
  state.selectedId = id
  state.envelope = readEnvelope()
  renderObservationSelect()
  return currentObs()
}

function saveEditorPiece() {
  let obs = currentObs()
  const note = $('note').value
  if (!note.trim()) return { ok: false, reason: 'empty' }
  if (!obs) obs = ensureEditorObservation()
  if (!obs) return { ok: false, reason: 'no-observation' }

  // 表单里的点位/巡检员是当前观察的显式编辑，同步到观察头（片段仍绑定同一 pointCode）。
  const site = $('site').value.trim()
  const author = $('author').value.trim()
  if (site || author) {
    mutateObservation(obs.observationId, (o) => {
      if (site) o.siteLabel = site
      if (author) o.author = author
    })
    state.envelope = readEnvelope()
    obs = currentObs()
  }

  // 已确认片段是不可变事实；之后的编辑生成新的续办片段，而不是改写日志。
  const existing = state.editor.pieceId ? obs.pieces.find((p) => p.id === state.editor.pieceId) : null
  if (existing?.state === PIECE_STATE.CONFIRMED) {
    state.editor.pieceId = null
    state.editor.kind = PIECE_KIND.NOTE
    state.editor.title = '确认后的补充'
  }

  const input = buildPieceInputFromForm()
  if (!input) return { ok: false }
  if (!state.editor.pieceId) {
    state.editor.pieceId = uid('piece')
    input.id = state.editor.pieceId
  }

  let result
  mutateObservation(obs.observationId, (o) => {
    result = upsertPiece(o, input)
  })
  if (result?.skipped) {
    state.editor.pieceId = uid('piece')
    input.id = state.editor.pieceId
    mutateObservation(obs.observationId, (o) => {
      result = upsertPiece(o, input)
    })
  }
  state.envelope = readEnvelope()
  const savedPiece = result?.piece
  if (savedPiece) {
    state.editor.pieceId = savedPiece.id
    writeWindowDraft(obs.observationId, { ...input, id: savedPiece.id, revision: savedPiece.revision })
  }
  state.editor.dirty = false
  state.echoStale = false
  renderRecovery()
  renderObservationSelect()
  postChange(obs.observationId)
  return { ok: true, piece: savedPiece }
}

function scheduleAutosave() {
  state.editor.dirty = true
  clearTimeout(state.saveTimer)
  state.saveTimer = setTimeout(() => {
    try {
      saveEditorPiece()
    } catch (err) {
      notify(err.message || '自动保存失败', true)
    }
  }, 500)
}

function flushOnLeave() {
  clearTimeout(state.saveTimer)
  try {
    const obs = currentObs()
    if (obs && $('note')?.value.trim()) {
      // 离开前台的保存必须同步落盘；只走 localStorage 片段通道。
      saveEditorPiece()
    }
  } catch {
    /* pagehide 中无法再提示，存储层并集合并仍保证不覆盖 */
  }
}

/* ---------------- 恢复面板渲染 ---------------- */

function renderObservationSelect() {
  const select = $('observation-select')
  if (!select) return
  const ids = Object.keys(state.envelope.observations).sort((a, b) => {
    const oa = state.envelope.observations[a]
    const ob = state.envelope.observations[b]
    return String(ob.updatedAt || '').localeCompare(String(oa.updatedAt || ''))
  })
  if (!ids.includes(state.selectedId)) state.selectedId = ids[0] || null
  select.replaceChildren()
  if (!ids.length) {
    select.append(el('option', { value: '', text: '暂无原观察（可在上方表单填写后保存）' }))
  }
  for (const id of ids) {
    const obs = state.envelope.observations[id]
    const view = buildRecoveryView(obs)
    const opt = el('option', {
      value: id,
      text: `${view.siteLabel || id}｜${statusText(view.status)}｜${obs.pieces.length} 个版本`,
    })
    select.append(opt)
  }
  select.value = state.selectedId || ''
}

function statusText(status) {
  return {
    editing: '编辑中',
    conflict: '两版冲突待恢复',
    'merged-ready': '合并笔记待确认',
    confirmed: '已确认',
    'partially-confirmed': '部分已确认·补记待续办',
  }[status] || status
}

function renderRecovery() {
  const obs = currentObs()
  const summary = $('recovery-summary')
  const list = $('conflict-list')
  const confirmedList = $('confirmed-list')
  const auditList = $('audit-list')
  const banner = $('recovery-banner')
  if (!summary || !list) return

  summary.replaceChildren()
  list.replaceChildren()
  confirmedList?.replaceChildren()
  auditList?.replaceChildren()
  if ($('incident-detail')) $('incident-detail').replaceChildren()

  if (!obs) {
    banner.textContent = '还没有可恢复的原观察。填写上方现场观察并保存，或点「载入西闸 P12 冲突现场」复现两窗覆盖。'
    summary.append(el('p', { class: 'muted', text: '恢复入口会把同一原观察下的图标补记、网页复查与已确认日志分别列出。' }))
    syncActionButtons(null)
    return
  }

  const view = buildRecoveryView(obs)
  banner.textContent = view.conflict
    ? `检测到冲突：${view.conflict.reason}`
    : view.status === 'partially-confirmed'
      ? '雨后记录已确认入本机日志；仍有补记作为关联材料待值班员续办。'
      : view.status === 'merged-ready'
        ? '已形成一份带完整出处的合并笔记，可共同提交确认。'
        : view.status === 'confirmed'
          ? '该原观察的复查已确认真实写入本机日志。'
          : '当前原观察的版本均已保存，可继续编辑或确认。'
  banner.className = `recovery-banner banner-${view.status === 'conflict' ? 'warn' : view.status === 'confirmed' ? 'ok' : 'info'}`

  const head = el('div', { class: 'obs-head' }, [
    el('strong', { text: view.siteLabel }),
    badge(statusText(view.status), view.status === 'conflict' ? 'warn' : view.status === 'confirmed' ? 'ok' : 'info'),
  ])
  const meta = el('div', { class: 'obs-meta', text:
    `原观察时点 ${formatDateTime(view.createdAt)} · 巡检员 ${view.author || '未署名'} · 点位 ${view.pointCode || '—'} · 版本修订 r${view.revision}` })
  summary.append(head, meta)

  // 未了结版本卡片
  const live = view.liveVersions
  if (!live.length) {
    list.append(el('p', { class: 'empty-inline', text: '没有待处理的未确认版本。' }))
  }
  for (const p of live) {
    const card = el('article', {
      class: `version-card state-${p.state}`,
      'data-testid': `version-card-${p.id}`,
      'data-piece-id': p.id,
    }, [
      el('header', { class: 'version-head' }, [
        el('strong', { text: p.title }),
        badge(p.stateLabel, p.state === 'handed-off' ? 'info' : p.state === 'merged' ? 'ok' : 'warn'),
      ]),
      el('p', { class: 'version-meta', text:
        `${p.sourceLabel} · 录入 ${p.author || '未署名'} · 原时点 ${formatDateTime(p.createdAt)}` +
        (p.observedAt ? ` · 现场时间 ${formatDateTime(p.observedAt)}` : '') +
        ` · 最近保存 ${formatDateTime(p.savedAt)}` +
        (p.dutyOfficer ? ` · 移交 ${p.dutyOfficer}` : '') }),
      el('p', { class: 'version-note', text: p.note }),
      el('div', { class: 'version-actions' }, [
        el('button', {
          class: 'link-btn', type: 'button', 'data-testid': `continue-piece-${p.id}`,
          onClick: () => void continuePiece(p.id), text: p.state === 'handed-off' ? '继续办理补记' : '载入表单编辑/回显',
        }),
        p.state === PIECE_STATE.PENDING
          ? el('button', {
              class: 'link-btn', type: 'button', 'data-testid': `confirm-piece-${p.id}`,
              onClick: () => void confirmPiece(p.id), text: '单独确认此版本',
            })
          : null,
        p.kind === PIECE_KIND.SUPPLEMENT && p.state === PIECE_STATE.PENDING
          ? el('button', {
              class: 'link-btn', type: 'button', 'data-testid': `handoff-piece-${p.id}`,
              onClick: () => void handoffPiece(p.id), text: '交值班员续办',
            })
          : null,
      ]),
    ])
    list.append(card)
  }

  // 已确认日志
  if (confirmedList) {
    if (!view.confirmed.length) {
      confirmedList.append(el('p', { class: 'empty-inline', text: '尚无确认记录；确认后这里只出现真实写入本机日志的版本。' }))
    }
    for (const r of view.confirmed) {
      const card = el('article', {
        class: 'confirmed-card',
        'data-testid': `confirmed-record-${r.confirmKey}`,
        'data-confirm-key': r.confirmKey,
      }, [
        el('header', { class: 'version-head' }, [
          el('strong', { text: `✓ ${r.title}` }),
          badge('已确认入本机日志', 'ok'),
        ]),
        el('p', { class: 'version-meta', text:
          `确认键 ${r.confirmKey} · 巡检员 ${r.author || '—'} · 原时点 ${formatDateTime(r.originalCreatedAt)} · 现场时间 ${formatDateTime(r.observedAt)} · 确认于 ${formatDateTime(r.confirmedAt)}` }),
        el('p', { class: 'version-note', text: r.note }),
        el('p', { class: 'version-meta', text:
          `事实来源：${(r.sources || []).map((s) => `${s.sourceLabel}「${s.title}」`).join('、')}` }),
      ])
      confirmedList.append(card)
    }
  }

  // 审计 / 覆盖定位
  if (auditList) {
    if (!view.incidents.length) {
      auditList.append(el('p', { class: 'empty-inline', text: '没有检测到覆盖事件；所有保存均按片段合并。' }))
    }
    for (const inc of view.incidents) {
      const card = el('article', {
        class: `incident-card incident-${inc.type}`,
        'data-testid': `incident-${inc.id}`,
        'data-incident-id': inc.id,
      }, [
        el('header', { class: 'version-head' }, [
          el('strong', { text: `⚠ ${incidentTitle(inc.type)}` }),
          badge(inc.status === 'located' ? '已定位' : inc.status || '记录', inc.status === 'located' ? 'warn' : 'info'),
        ]),
        el('p', { class: 'version-meta', text: `${formatDateTime(inc.at)} · ${inc.culpritLabel || inc.source || '未知窗口'}` }),
        inc.staleNotePreview ? el('p', { class: 'incident-stale', text: `旧回显内容：${inc.staleNotePreview}` }) : null,
        (inc.lostPreviews || []).length
          ? el('ul', { class: 'lost-list' }, inc.lostPreviews.map((lp) => el('li', null, [
              el('strong', { text: `${lp.title}：` }), document.createTextNode(lp.preview || ''),
            ])))
          : null,
        el('p', { class: 'version-meta', text: inc.message || '' }),
        el('div', { class: 'version-actions' }, [
          el('button', {
            class: 'link-btn', type: 'button', 'data-testid': `locate-incident-${inc.id}`,
            onClick: () => showIncidentLocation(inc.id), text: '定位那次覆盖',
          }),
        ]),
      ])
      auditList.append(card)
    }
  }

  syncActionButtons(view)
}

function incidentTitle(type) {
  return {
    'silent-overwrite': '旧窗口覆盖事件',
    'stale-snapshot': '过旧版本保存（已合并拦截）',
    'cross-point': '跨点位混入拦截',
    'save-failed': '保存状态不明',
  }[type] || '恢复审计事件'
}

function syncActionButtons(view) {
  const mergeBtn = $('merge-confirm')
  const recheckBtn = $('confirm-recheck')
  const handoffBtn = $('handoff-supplement')
  if (!mergeBtn || !recheckBtn || !handoffBtn) return
  if (!view) {
    mergeBtn.disabled = true
    recheckBtn.disabled = true
    handoffBtn.disabled = true
    mergeBtn.textContent = '合并两版并共同提交复查'
    return
  }
  const live = view.liveVersions
  const recheck = live.find((p) => p.kind === PIECE_KIND.RECHECK)
  const supplement = live.find((p) => p.kind === PIECE_KIND.SUPPLEMENT)
  mergeBtn.disabled = live.length === 0
  mergeBtn.textContent = live.length >= 2
    ? `合并 ${live.length} 个未确认版本并共同提交复查`
    : '合并当前版本并提交复查'
  recheckBtn.disabled = !recheck
  handoffBtn.disabled = !supplement
}

function showIncidentLocation(incidentId) {
  const obs = currentObs()
  if (!obs) return
  const found = locateIncidentCore(obs, incidentId)
  const detail = $('incident-detail')
  if (!detail || !found) return
  detail.replaceChildren()
  detail.append(
    el('div', { class: 'incident-detail-box', 'data-testid': 'incident-detail' }, [
      el('h4', { text: `覆盖定位：${found.incident.id}` }),
      el('p', { text: found.incident.message || '' }),
      el('p', { class: 'version-meta', text:
        `时间 ${formatDateTime(found.incident.at)}；来源窗口 ${found.incident.windowId || '—'}；事件类型 ${found.incident.type}` }),
      el('p', { text: '以下版本在覆盖后仍由恢复层保留，可直接核对/合并：' }),
      el('ul', { class: 'lost-list' }, found.relatedPieces.map((p) => el('li', null, [
        el('button', {
          class: 'link-btn', type: 'button',
          'data-testid': `locate-jump-${p.id}`,
          onClick: () => { void selectObservation(obs.observationId, { pieceId: p.id }) },
          text: `${p.title}（${p.sourceLabel}）`,
        }),
      ]))),
    ]),
  )
  for (const id of found.incident.lostPieceIds || []) {
    const card = document.querySelector(`[data-piece-id="${cssEscape(id)}"]`)
    card?.classList.add('highlight')
    card?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  notify('已定位覆盖事件，并高亮被影响的版本片段')
}

function cssEscape(value) {
  return String(value).replace(/["\\]/g, '\\$&')
}


/* ---------------- 本机日志列表 ---------------- */

async function renderLogs() {
  const items = await idbAll().catch(() => [])
  list(
    items,
    (el, row) => {
      const title = document.createElement('strong')
      title.textContent = row.site || row.pointCode || '未命名点位'
      const text = document.createElement('p')
      text.className = 'log-note'
      text.textContent = row.note || ''
      const meta = document.createElement('small')
      const author = row.author ? ` · 巡检员 ${row.author}` : ''
      const siteTime = row.observedAt ? ` · 现场时间 ${formatDateTime(row.observedAt)}` : ''
      meta.textContent = `${formatDateTime(row.confirmedAt || row.created)}${author}${siteTime} · ${row.confirmKey ? `确认键 ${row.confirmKey}` : coordinates(row.point)}`
      el.append(title, text, meta)
      if (row.observationId) {
        const btn = document.createElement('button')
        btn.className = 'link-btn'
        btn.type = 'button'
        btn.setAttribute('data-testid', `log-recover-${row.observationId}`)
        btn.textContent = '恢复进入原观察'
        btn.addEventListener('click', () => {
          void selectObservation(row.observationId, { pieceId: row.componentPieceIds?.[0] || null })
          $('recovery-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        })
        el.append(btn)
      }
    },
    '本机尚无观察记录。',
  )
}

function coordinates(point) {
  return point
    ? `${Number(point.lat).toFixed(5)}, ${Number(point.lon).toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : '尚未定位'
}

/* ---------------- 动作：选择 / 合并确认 / 分流 / 移交 / 续办 ---------------- */

async function refreshAll() {
  state.envelope = readEnvelope()
  ingestStoredWindowsAndLegacy()
  renderObservationSelect()
  renderRecovery()
  await renderLogs()
}

function ingestStoredWindowsAndLegacy() {
  // 1) 各窗口自有即时草稿键并入信封
  const windowDrafts = allWindowDrafts()
  if (windowDrafts.length) {
    const merged = ingestWindowDrafts(state.envelope, windowDrafts)
    state.envelope = commitEnvelope(merged)
  }
  // 2) 旧版单草稿迁移 / 覆盖定位
  let legacy = null
  try {
    legacy = JSON.parse(localStorage.getItem(LEGACY_DRAFT_KEY) || 'null')
  } catch {
    legacy = null
  }
  if (legacy && (legacy.note || legacy.site)) {
    const pcode = normalizePointCode(legacy.site || '')
    const targetObs = Object.values(state.envelope.observations).find(
      (o) => o.pointCode && pcode && (o.pointCode === pcode || String(legacy.site).includes(o.pointCode)),
    )
    if (targetObs) {
      const already = targetObs.incidents.some(
        (i) => i.type === 'silent-overwrite' && i.legacyDraftId === legacy.id,
      )
      if (!already) {
        mutateObservation(targetObs.observationId, (o) => recordLegacyOverwrite(o, legacy))
      }
    } else if (!state.envelope.observations[`legacy-${legacy.id}`]) {
      mutateObservation(`legacy-${legacy.id}`, (o) => {
        const migrated = createObservation({
          observationId: `legacy-${legacy.id}`,
          siteLabel: legacy.site || '旧版草稿',
          pointCode: normalizePointCode(legacy.site || ''),
          createdAt: legacy.createdAt || isoNow(),
        })
        Object.assign(o, migrated)
        upsertPiece(o, {
          id: `piece-legacy-${legacy.id}`,
          observationId: o.observationId,
          pointCode: o.pointCode,
          kind: PIECE_KIND.ORIGINAL,
          title: '旧版离线草稿迁移',
          note: legacy.note || '',
          source: CHANNELS.LEGACY,
          geo: legacy.point || null,
        })
      })
    }
    state.envelope = readEnvelope()
  }
}

async function selectObservation(observationId, opts = {}) {
  if (!observationId) return
  state.selectedId = observationId
  renderObservationSelect()
  renderRecovery()
  const obs = currentObs()
  if (!obs) return
  if (opts.pieceId) {
    const piece = obs.pieces.find((p) => p.id === opts.pieceId)
    if (piece) {
      if (piece.state === PIECE_STATE.HANDED_OFF) {
        const resumed = mutateObservation(obs.observationId, (o) => resumeHandoff(o, piece.id))
        const fresh = resumed.pieces.find((p) => p.id === piece.id)
        populateFormFromPiece(fresh, resumed)
        state.envelope = readEnvelope()
        renderRecovery()
        postChange(obs.observationId)
        return
      }
      populateFormFromPiece(piece, obs)
      return
    }
  }
  const view = buildRecoveryView(obs)
  const echoPiece = obs.pieces.find((p) => p.id === view.echo.pieceId) || null
  populateFormFromPiece(echoPiece || { note: view.echo.note, author: view.echo.author, observedAt: view.echo.observedAt }, obs)
}

async function mergeAndConfirm(opts = {}) {
  const selected = currentObs()
  if (!selected) throw new Error('请先选择要恢复的原观察')
  const observationId = selected.observationId

  // 同一轮合并复查已经确认过（连点 / 旧窗重发 / 另一窗口刚提交）：
  // 直接回传已有日志，绝不再合并、不再写第二条。
  const fresh = readEnvelope().observations[observationId] || selected
  const roundKey = `round:${fresh.roundKey}`
  const existingRound = fresh.confirmed.find((r) => r.confirmKey === roundKey)
  if (existingRound && !opts.force) {
    state.envelope = readEnvelope()
    await refreshAll()
    notify('同一轮复查已确认，本机日志只保留一条记录')
    return { ok: true, duplicated: true, record: existingRound }
  }

  const prepared = prepareObservation(observationId, (o) => {
    const already = o.confirmed.find((r) => r.confirmKey === `round:${o.roundKey}`)
    if (already) return { record: already, duplicated: true, mergedPieceId: null }
    const live = o.pieces.filter((p) =>
      [PIECE_STATE.PENDING, PIECE_STATE.HANDED_OFF].includes(p.state) &&
      p.kind !== PIECE_KIND.MERGED && p.note.trim(),
    )
    if (!live.length) throw new Error('没有可合并的未确认版本')
    const author = opts.author || $('author').value.trim() || undefined
    const merged = mergeVersions(o, { author })
    const result = confirmRound(o, { mergedPieceId: merged.mergedPiece.id, author })
    return {
      record: result.record,
      duplicated: result.duplicated,
      mergedPieceId: merged.mergedPiece.id,
    }
  })
  const { record, duplicated, mergedPieceId } = prepared.out
  if (!record) throw new Error('合并确认未完成')

  await commitConfirmation(prepared.env, record)
  clearWindowDraft()
  await refreshAll()
  if (mergedPieceId) await selectObservation(observationId, { pieceId: mergedPieceId })
  notify(
    duplicated
      ? '同一轮复查已确认过，本机日志只保留一条记录'
      : `已合并 ${record.componentPieceIds.length} 个版本并确认：${record.title}（本机日志 1 条）`,
    false,
  )
  return { ok: true, duplicated, record }
}

async function confirmRecheck() {
  const obs = currentObs()
  if (!obs) throw new Error('请先选择原观察')
  const prepared = prepareObservation(obs.observationId, (o) => {
    // 包含已确认片段：核心 confirmRound 会按确认键幂等返回，供旧窗重发重试。
    const recheck = o.pieces
      .filter((p) => p.kind === PIECE_KIND.RECHECK)
      .sort((a, b) => String(b.observedAt || b.savedAt).localeCompare(String(a.observedAt || a.savedAt)))[0]
    if (!recheck) throw new Error('没有可确认的雨后复查记录')
    const result = confirmRound(o, { pieceId: recheck.id })
    return { record: result.record, duplicated: result.duplicated }
  })
  const { record, duplicated } = prepared.out
  await commitConfirmation(prepared.env, record)
  await refreshAll()
  await selectObservation(obs.observationId)
  notify(
    duplicated
      ? '该雨后复查已确认，本机日志未重复写入'
      : `雨后记录已按现场时间 ${formatDateTime(record.observedAt)} 确认入本机日志`,
  )
  return { ok: true, duplicated, record }
}

async function confirmPiece(pieceId) {
  const obs = currentObs()
  if (!obs) throw new Error('请先选择原观察')
  const prepared = prepareObservation(obs.observationId, (o) => {
    const result = confirmRound(o, { pieceId })
    return { record: result.record, duplicated: result.duplicated }
  })
  const { record, duplicated } = prepared.out
  if (!record) throw new Error('确认失败')
  await commitConfirmation(prepared.env, record)
  await refreshAll()
  await selectObservation(obs.observationId)
  notify(duplicated ? '该版本已确认，未重复写日志' : `版本「${record.title}」已确认入本机日志`)
  return { ok: true, duplicated, record }
}

async function handoffPiece(pieceId, officerOverride) {
  const obs = currentObs()
  if (!obs) throw new Error('请先选择原观察')
  const officer =
    String(officerOverride || '').trim() ||
    $('duty-officer')?.value.trim() ||
    P12_SCENARIO.dutyOfficer ||
    '值班员'
  let piece
  mutateObservation(obs.observationId, (o) => {
    const result = handOffPiece(o, { pieceId, dutyOfficer: officer })
    piece = result.piece
    mirrorHandoffToVue(o, result.piece, result.handoff)
  })
  state.envelope = readEnvelope()
  renderRecovery()
  renderObservationSelect()
  postChange(obs.observationId)
  notify(`补记「${piece?.title || ''}」已作为关联材料交 ${officer} 续办，仍可在恢复入口继续`)
  return { ok: true, pieceId, dutyOfficer: officer }
}

async function continuePiece(pieceId) {
  const obs = currentObs()
  if (!obs) return
  await selectObservation(obs.observationId, { pieceId })
  $('note')?.focus()
  notify('已载入该版本，可继续编辑；离开前台会按原时点与作者保存')
}

/* ---------------- 场景播种 / 重置 / 导出 ---------------- */

async function seedP12() {
  const fixture = createP12Fixture()
  // 用标准现场替换恢复信封（保留其他观察），并写入旧版快照键以复现覆盖现场。
  const env = readEnvelope()
  env.observations[fixture.observation.observationId] = fixture.observation
  writeEnvelope(env)
  try {
    localStorage.setItem(LEGACY_DRAFT_KEY, JSON.stringify(fixture.legacyDraft))
  } catch {
    /* ignore */
  }
  // 清掉本窗口可能残留的临时窗口键，避免污染标准场景
  clearWindowDraft()
  state.envelope = readEnvelope()
  state.selectedId = fixture.observation.observationId
  await refreshAll()
  await selectObservation(fixture.observation.observationId)
  postChange(fixture.observation.observationId)
  notify('已载入西闸 P12 冲突现场：图标补记与网页雨后复查均保留在恢复面板')
  return { ok: true, observationId: fixture.observation.observationId }
}

async function resetAll() {
  localStorage.removeItem(ENVELOPE_KEY)
  localStorage.removeItem(LEGACY_DRAFT_KEY)
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i)
    if (key && key.startsWith(WINDOW_KEY_PREFIX)) localStorage.removeItem(key)
  }
  removeVueMirror()
  await idbClear().catch(() => {})
  state.envelope = emptyEnvelope()
  state.selectedId = null
  state.editor = { observationId: null, pieceId: null, kind: PIECE_KIND.NOTE, title: '', geo: null, dirty: false }
  $('site').value = ''
  $('note').value = ''
  $('author').value = ''
  $('observed-at').value = ''
  renderLocation()
  await refreshAll()
  notify('已清空恢复数据与本机日志（示例种子不受影响）')
  return { ok: true }
}

async function exportLogs() {
  const logs = await idbAll()
  const url = URL.createObjectURL(new Blob([JSON.stringify(logs, null, 2)], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = 'field-notebook.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 5000)
  notify(`已导出 ${logs.length} 条本机确认日志`)
  return { ok: true, count: logs.length }
}

/* ---------------- 跨窗口同步 ---------------- */

let channelBC = null
try {
  channelBC = new BroadcastChannel(CHANNEL_EVENT)
  channelBC.onmessage = () => scheduleRefresh()
} catch {
  channelBC = null
}

function postChange(observationId) {
  try {
    channelBC?.postMessage({ type: 'state-changed', observationId, at: isoNow(), windowId })
  } catch {
    /* ignore */
  }
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer)
  state.refreshTimer = setTimeout(async () => {
    const previousSelected = state.selectedId
    state.envelope = readEnvelope()
    ingestStoredWindowsAndLegacy()
    renderObservationSelect()
    renderRecovery()
    await renderLogs()
    if (state.selectedId !== previousSelected && previousSelected) state.selectedId = previousSelected
    // 表单未在编辑时，跟随最新回显；正在输入则给出刷新提示，绝不覆盖键入。
    if (!state.editor.dirty) {
      const obs = currentObs()
      if (obs) {
        const view = buildRecoveryView(obs)
        const piece = obs.pieces.find((p) => p.id === view.echo.pieceId)
        if (piece && $('note').value !== piece.note) {
          populateFormFromPiece(piece, obs)
        }
      }
    } else {
      state.echoStale = true
      updateEchoNotice()
    }
  }, 120)
}

window.addEventListener('storage', (e) => {
  if (e.key === ENVELOPE_KEY || e.key === LEGACY_DRAFT_KEY || (e.key && e.key.startsWith(WINDOW_KEY_PREFIX))) {
    scheduleRefresh()
  }
})
window.addEventListener('pageshow', () => {
  void refreshAll()
})

/* ---------------- 定位按钮（定位当前观察的覆盖事件） ---------------- */

function bindUI() {
  $('observation-select')?.addEventListener('change', (e) => {
    void selectObservation(e.target.value)
  })
  $('echo-apply')?.addEventListener('click', applyLatestEcho)
  $('locate-overwrite')?.addEventListener('click', () => {
    const obs = currentObs()
    const inc = obs?.incidents?.[0]
    if (inc) showIncidentLocation(inc.id)
    else notify('当前原观察没有覆盖事件记录')
  })

  $('form').addEventListener('input', (e) => {
    if (e.target.id === 'locate') return
    scheduleAutosave()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushOnLeave()
  })
  window.addEventListener('pagehide', flushOnLeave)

  action($('locate'), 'click', async () => {
    if (!navigator.geolocation) throw new Error('此设备无法定位，可以手工填写点位')
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 10000, enableHighAccuracy: true }),
    )
    state.editor.geo = { lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy }
    renderLocation()
    scheduleAutosave()
    notify('定位已加入当前观察片段')
  })

  action($('form'), 'submit', async () => {
    clearTimeout(state.saveTimer)
    const site = $('site').value.trim()
    const note = $('note').value.trim()
    if (!site || !note) throw new Error('请填写点位和笔记')
    // 确保有观察上下文
    if (!currentObs()) {
      const id = uid('obs')
      mutateObservation(id, (o) => {
        Object.assign(o, createObservation({ observationId: id, siteLabel: site, pointCode: normalizePointCode(site), author: $('author').value.trim() }))
      })
      state.selectedId = id
    }
    const saved = saveEditorPiece()
    if (!saved.ok) throw new Error('草稿未能保存，请重试')
    const obs = currentObs()
    const pieceId = state.editor.pieceId
    // 先写 IndexedDB 本机日志，成功后再提交确认状态（避免“显示已同步却未保存”）
    const prepared = prepareObservation(obs.observationId, (o) => {
      const result = confirmRound(o, { pieceId })
      return { record: result.record, duplicated: result.duplicated }
    })
    const { record, duplicated } = prepared.out
    await commitConfirmation(prepared.env, record)
    clearWindowDraft()
    await refreshAll()
    // 提交后开启全新的空白现场编辑（与旧版体验一致）
    state.selectedId = null
    renderObservationSelect()
    $('form').reset()
    $('author').value = ''
    $('observed-at').value = ''
    state.editor = { observationId: null, pieceId: null, kind: PIECE_KIND.NOTE, title: '', geo: null, dirty: false }
    renderLocation()
    notify(duplicated ? '该内容已确认过，本机日志未重复写入' : '已保存并写入本机日志')
  })

  action($('merge-confirm'), 'click', () => mergeAndConfirm())
  action($('confirm-recheck'), 'click', () => confirmRecheck())
  action($('handoff-supplement'), 'click', async () => {
    const obs = currentObs()
    const supplement = obs?.pieces
      .filter((p) => p.kind === PIECE_KIND.SUPPLEMENT && [PIECE_STATE.PENDING].includes(p.state))
      .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)))[0]
    if (!supplement) throw new Error('没有待移交的补记')
    await handoffPiece(supplement.id)
  })
  action($('seed-scenario'), 'click', () => seedP12())
  action($('reset-recovery'), 'click', () => resetAll())
  action($('export'), 'click', () => exportLogs())
}

/* ---------------- 启动 + 自动化 API ---------------- */

async function boot() {
  bindUI()
  state.envelope = readEnvelope()
  ingestStoredWindowsAndLegacy()
  // 默认选中最近更新的观察（通常是 P12 现场）
  const ids = Object.keys(state.envelope.observations)
  if (ids.length) {
    ids.sort((a, b) =>
      String(state.envelope.observations[b].updatedAt || '').localeCompare(String(state.envelope.observations[a].updatedAt || '')),
    )
    state.selectedId = ids[0]
  }
  renderObservationSelect()
  renderRecovery()
  await renderLogs()
  const obs = currentObs()
  if (obs) {
    const view = buildRecoveryView(obs)
    const piece = obs.pieces.find((p) => p.id === view.echo.pieceId)
    populateFormFromPiece(piece || { note: view.echo.note, author: view.echo.author, observedAt: view.echo.observedAt }, obs)
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => notify('离线启动未就绪，请联网重开一次', true))
  }
  if (new URLSearchParams(location.search).get('seed') === 'p12') {
    await seedP12()
  }
  return true
}

const bootPromise = boot().catch((err) => {
  console.error('[field-recovery] boot failed', err)
  notify(err.message || '恢复模块启动失败', true)
  throw err
})

window.FieldNotebook = {
  version: '2.0.0',
  core: {
    createP12Fixture, mergeVersions, confirmRound, handOffPiece, resumeHandoff, upsertPiece,
    mergeEnvelopes, buildRecoveryView, parseEnvelope, RecoveryError, P12_SCENARIO,
  },
  channel,
  windowId,
  ready: bootPromise,
  getEnvelope: () => readEnvelope(),
  getView: (id) => buildRecoveryView(readEnvelope().observations[id || state.selectedId] || null),
  select: (id, opts) => selectObservation(id, opts),
  seedP12,
  resetAll,
  saveForm: () => saveEditorPiece(),
  mergeConfirm: (opts) => mergeAndConfirm(opts),
  confirmRecheck: () => confirmRecheck(),
  confirmPiece: (id) => confirmPiece(id),
  handoffPiece: (id, officer) => handoffPiece(id, officer),
  continuePiece: (id) => continuePiece(id),
  exportLogs,
  idbAll,
}

export { boot }
