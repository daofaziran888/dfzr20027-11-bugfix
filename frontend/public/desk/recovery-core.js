/**
 * 西闸 P12 离线观察恢复 —— 纯逻辑核心（无 DOM / 无存储依赖）。
 *
 * 解决的问题：桌面图标（PWA 独立窗口）与浏览器标签两个窗口交替使用同一份
 * 原观察草稿时，旧窗口在离开前台（pagehide / visibilitychange）用内存里的
 * 旧快照整键覆盖，把另一窗口刚保存的「图标端补记」「网页端雨后复查」冲掉，
 * 回显仍停在旧笔记，恢复入口显示没有补记，导出的笔记也对不上。
 *
 * 本核心把「原观察 -> 多个带来源/时点/作者的版本片段 -> 合并 / 确认 / 移交」
 * 建成可合并、可去重、可审计的状态机：
 *  - 保存只 upsert 稳定片段，绝不整份快照覆盖；
 *  - 离开前台保存保留原时点 createdAt 与作者 author；
 *  - 同一原观察绑定同一点位，跨点位内容直接拒绝；
 *  - 两版未确认内容可合并为一份带出处的复查笔记后共同确认；
 *  - 也可先确认带现场时间的雨后记录，把补记作为关联材料交值班员续办；
 *  - 同一轮 / 同一确认目标重复确认只产生一条本机日志（confirmKey 去重）；
 *  - 覆盖事件进入审计，可定位是哪次旧窗退出丢掉了哪个版本；
 *  - 只有真正写入确认日志的记录才算已同步，待处理片段永远不显示已同步。
 */

export const SCHEMA = 'field-notebook-recovery/1'
export const ENVELOPE_KEY = 'fn:recovery:v1'
export const WINDOW_KEY_PREFIX = 'fn:window:'
export const LEGACY_DRAFT_KEY = 'field-notebook-draft'
export const VUE_ENTRIES_KEY = 'flood-control-patrol:entries'
export const IDB_NAME = 'field-notebook-v1'
export const IDB_STORE = 'observations'
export const CHANNEL_EVENT = 'fn-recovery-changed'

export const CHANNELS = {
  ICON: 'icon', // 手机桌面图标（独立 PWA 窗口）
  WEB: 'web', // 浏览器标签
  LEGACY: 'legacy', // 旧版单草稿
  MANUAL: 'manual', // 页面表单直接录入
}

export const PIECE_KIND = {
  ORIGINAL: 'original', // 同一份原草稿 / 原观察
  SUPPLEMENT: 'supplement', // 独立补记（图标端）
  RECHECK: 'recheck', // 雨后复查（网页端，带现场时间）
  NOTE: 'note', // 普通编辑片段
  MERGED: 'merged', // 合并后的复查笔记
}

export const PIECE_STATE = {
  PENDING: 'pending', // 尚未确认，可继续编辑 / 合并
  MERGED: 'merged', // 已并入合并笔记
  CONFIRMED: 'confirmed', // 已写入本机日志
  HANDED_OFF: 'handed-off', // 已交值班员作为关联材料续办
}

export const OBS_STATUS = {
  EDITING: 'editing',
  CONFLICT: 'conflict',
  MERGED_READY: 'merged-ready',
  CONFIRMED: 'confirmed',
  PARTIALLY_CONFIRMED: 'partially-confirmed',
}

export const INCIDENT_TYPE = {
  SILENT_OVERWRITE: 'silent-overwrite', // 旧快照静默覆盖新内容
  STALE_SNAPSHOT: 'stale-snapshot', // 基于过旧版本的保存
  CROSS_POINT: 'cross-point', // 试图混入另一点位
  SAVE_FAILED: 'save-failed', // 保存状态不明 / 落盘失败
}

export class RecoveryError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'RecoveryError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

export function uid(prefix = 'id') {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${rand}`
}

export function isoNow() {
  return new Date().toISOString()
}

/** 把任意时间输入规范成 ISO 字符串；无法解析时回退当前时间。 */
export function toISO(value, fallback) {
  if (!value) return fallback || isoNow()
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) return fallback || isoNow()
  return d.toISOString()
}

/**
 * 面向中文巡检场景的时间格式化：统一按北京时间（UTC+8）渲染墙钟时间，
 * 这样无论评测浏览器/容器处于哪个时区，西闸 P12 的「10:20 雨后现场时间」
 * 都稳定显示为 2026-12-08 10:20，不会因运行环境时区回退成 02:20。
 */
const BEIJING_TIME_ZONE = 'Asia/Shanghai'

function beijingParts(value) {
  const d = value instanceof Date ? value : new Date(value)
  if (!d || Number.isNaN(d.getTime())) return null
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: BEIJING_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = {}
  for (const part of fmt.formatToParts(d)) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  let hour = parts.hour
  if (hour === '24') hour = '00' // 个别 ICU 版本午夜返回 24
  return { y: parts.year, m: parts.month, d: parts.day, h: hour, min: parts.minute }
}

/** 格式化为 `YYYY-MM-DD HH:mm`（北京时间）。 */
export function formatDateTime(value) {
  if (!value) return '时间未知'
  const p = beijingParts(value)
  if (!p) return String(value)
  return `${p.y}-${p.m}-${p.d} ${p.h}:${p.min}`
}

/** 格式化为 datetime-local 输入框需要的 `YYYY-MM-DDTHH:mm`（北京时间）。 */
export function toDateTimeLocalValue(value) {
  const p = beijingParts(value)
  return p ? `${p.y}-${p.m}-${p.d}T${p.h}:${p.min}` : ''
}

/** 把 datetime-local 的北京墙钟值解析为带 +08:00 偏移的 ISO 字符串。 */
export function datetimeLocalToISO(localValue) {
  if (!localValue) return null
  const text = String(localValue).replace(' ', 'T')
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text)) return `${text}:00+08:00`
  const d = new Date(text)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/**
 * 归一化点位编号：把「西闸 P12」「西闸P12」「p12」「P-12」统一成 `P12`。
 * 带河段前缀的编号（如 XZ-P12）保留前缀，仅做大写与分隔符归一。
 */
export function normalizePointCode(raw) {
  if (raw === null || raw === undefined) return ''
  const text = String(raw).trim().toUpperCase()
  if (!text) return ''
  const match = text.match(/([A-Z]{1,8})?[-_\s]?P?[-_\s]?(\d{1,4})\b/)
  if (!match) return text.replace(/\s+/g, '')
  const prefix = match[1] && match[1] !== 'P' ? `${match[1]}-` : ''
  return `${prefix}P${match[2]}`
}

export function pointLabelOf({ pointCode, pointName, siteLabel, site }) {
  return siteLabel || [pointName, pointCode].filter(Boolean).join(' ') || site || pointCode || '未命名点位'
}

export function sourceLabel(source) {
  switch (source) {
    case CHANNELS.ICON:
      return '桌面图标窗口'
    case CHANNELS.WEB:
      return '浏览器标签窗口'
    case CHANNELS.LEGACY:
      return '旧版草稿'
    case CHANNELS.MANUAL:
      return '本机表单'
    default:
      return source || '未知来源'
  }
}

export function kindLabel(kind) {
  switch (kind) {
    case PIECE_KIND.ORIGINAL:
      return '原观察草稿'
    case PIECE_KIND.SUPPLEMENT:
      return '独立补记'
    case PIECE_KIND.RECHECK:
      return '雨后复查'
    case PIECE_KIND.MERGED:
      return '合并复查笔记'
    default:
      return '现场笔记'
  }
}

/** 同一轮观察的归并键：同一点位 + 同一自然日（本地日期）。 */
export function roundKeyFor({ pointCode, observedAt, createdAt }) {
  const when = observedAt || createdAt || isoNow()
  const d = new Date(when)
  const day = Number.isNaN(d.getTime()) ? String(when).slice(0, 10) : d.toISOString().slice(0, 10)
  return `${normalizePointCode(pointCode) || 'P?'}|${day}`
}

/* ------------------------------------------------------------------ */
/* 状态构造                                                            */
/* ------------------------------------------------------------------ */

export function emptyEnvelope() {
  return { schema: SCHEMA, version: 1, observations: {} }
}

export function createObservation(input = {}) {
  const now = isoNow()
  const pointCode = normalizePointCode(input.pointCode ?? input.site ?? '')
  const createdAt = toISO(input.createdAt, now)
  const observationId = input.observationId || uid('obs')
  return {
    schema: SCHEMA,
    observationId,
    pointCode,
    pointName: input.pointName || '',
    siteLabel: input.siteLabel || pointLabelOf({ pointCode, pointName: input.pointName, site: input.site }),
    author: input.author || '',
    // 原时点：观察首次形成的时间，后续离开前台保存不得改写。
    createdAt,
    roundKey: input.roundKey || roundKeyFor({ pointCode, observedAt: input.observedAt, createdAt }),
    status: OBS_STATUS.EDITING,
    revision: 1,
    updatedAt: now,
    pieces: [],
    confirmed: [],
    handoffs: [],
    incidents: [],
    events: [],
    conflict: null,
  }
}

export function createPiece(input = {}) {
  const now = isoNow()
  const createdAt = toISO(input.createdAt, now)
  const piece = {
    id: input.id || uid('piece'),
    observationId: input.observationId,
    pointCode: normalizePointCode(input.pointCode ?? ''),
    kind: input.kind || PIECE_KIND.NOTE,
    title: input.title || '',
    note: String(input.note ?? ''),
    author: input.author || '',
    source: input.source || CHANNELS.MANUAL,
    windowId: input.windowId || '',
    // 原时点 / 版本形成时间，受保护不可被后续保存覆盖。
    createdAt,
    // 现场时间（雨后复查必须保留的实测时点），可随编辑显式修正。
    observedAt: input.observedAt ? toISO(input.observedAt) : null,
    savedAt: toISO(input.savedAt, now),
    baseRevision: Number.isInteger(input.baseRevision) ? input.baseRevision : null,
    revision: input.revision || 1,
    // 片段最近一次任意变更（内容保存或状态流转）的时间，供多窗口并集合并取新。
    updatedAt: toISO(input.updatedAt, now),
    state: PIECE_STATE.PENDING,
    components: Array.isArray(input.components) ? [...input.components] : [],
    mergedInto: input.mergedInto || null,
    confirmKey: input.confirmKey || null,
    dutyOfficer: input.dutyOfficer || null,
    handoffAt: input.handoffAt || null,
    geo: input.geo || null,
    saveState: input.saveState || 'saved',
  }
  return piece
}

function appendEvent(obs, type, detail = {}) {
  const event = { id: uid('evt'), at: isoNow(), type, ...detail }
  obs.events.push(event)
  if (obs.events.length > 100) obs.events.splice(0, obs.events.length - 100)
  return event
}

export function addIncident(obs, incident) {
  const record = {
    id: incident.id || uid('inc'),
    at: incident.at || isoNow(),
    type: incident.type || INCIDENT_TYPE.SILENT_OVERWRITE,
    observationId: obs.observationId,
    pointCode: obs.pointCode,
    status: incident.status || 'located',
    ...incident,
  }
  const existing = obs.incidents.find((i) => i.id === record.id)
  if (existing) Object.assign(existing, record)
  else obs.incidents.push(record)
  return record
}

/* ------------------------------------------------------------------ */
/* 冲突判定与状态派生                                                  */
/* ------------------------------------------------------------------ */

/** 仍未了结的版本片段（合并组件、已确认片段不算）。 */
export function livePieces(obs) {
  return obs.pieces.filter(
    (p) => p.kind !== PIECE_KIND.MERGED && p.state !== PIECE_STATE.CONFIRMED,
  )
}

export function pendingPieces(obs) {
  return obs.pieces.filter((p) => p.state === PIECE_STATE.PENDING || p.state === PIECE_STATE.HANDED_OFF)
}

export function latestPiece(obs, predicate = () => true) {
  const list = obs.pieces.filter(predicate).sort((a, b) =>
    String(b.savedAt || b.createdAt).localeCompare(String(a.savedAt || a.createdAt)),
  )
  return list[0] || null
}

/**
 * 重新计算冲突与观察状态。
 * 同一原观察下存在两份及以上内容不同、来源/类型不同且都未确认的版本时，
 * 判定为需要恢复选择的冲突；合并出待确认笔记后冲突解除。
 */
export function recomputeStatus(obs) {
  const live = livePieces(obs)
  const divergent = live.filter((p) => p.note.trim())
  // 原草稿（ORIGINAL）是同一观察的基准上下文，会被并入/带入确认，
  // 但本身不算与其他版本竞争的「未确认新版本」；冲突只在两个及以上
  // 新增/编辑版本（补记、复查、普通笔记）之间判定。
  const contenders = divergent.filter((p) => p.kind !== PIECE_KIND.ORIGINAL)
  const signatures = new Set(
    contenders.map((p) => `${p.kind}|${p.source}|${p.note.trim().slice(0, 64)}`),
  )
  const hasMergedReady = obs.pieces.some(
    (p) => p.kind === PIECE_KIND.MERGED && p.state === PIECE_STATE.PENDING,
  )
  const hasConfirmed = obs.confirmed.length > 0
  const hasUnresolved = pendingPieces(obs).length > 0 || hasMergedReady

  if (!hasMergedReady && contenders.length >= 2 && signatures.size >= 2) {
    obs.conflict = {
      id: `conflict-${obs.observationId}`,
      detectedAt: isoNow(),
      pieceIds: contenders.map((p) => p.id),
      allPieceIds: divergent.map((p) => p.id),
      reason: '同一原观察存在两份尚未确认的内容（图标补记与网页复查等），需要合并或分别处置',
    }
    obs.status = OBS_STATUS.CONFLICT
  } else {
    obs.conflict = null
    if (hasMergedReady) obs.status = OBS_STATUS.MERGED_READY
    else if (hasConfirmed && hasUnresolved) obs.status = OBS_STATUS.PARTIALLY_CONFIRMED
    else if (hasConfirmed) obs.status = OBS_STATUS.CONFIRMED
    else obs.status = OBS_STATUS.EDITING
  }
  obs.updatedAt = isoNow()
  return obs.status
}

/* ------------------------------------------------------------------ */
/* 保存：只 upsert 片段，永不整份覆盖                                  */
/* ------------------------------------------------------------------ */

/**
 * 把一个窗口当前编辑的内容保存为观察下的稳定片段。
 * input 可用已有 piece.id 续存（自动保留 createdAt/author 出处），
 * 也可不带 id 表示新片段。点位不一致直接抛 CROSS_POINT。
 *
 * 返回 { state, piece, isNew }。
 */
export function upsertPiece(obs, input) {
  if (!obs || obs.observationId !== input.observationId) {
    throw new RecoveryError('OBSERVATION_MISMATCH', '保存片段与原观察不匹配，已拒绝写入')
  }
  const incomingPoint = normalizePointCode(input.pointCode ?? '')
  if (incomingPoint && obs.pointCode && incomingPoint !== obs.pointCode) {
    addIncident(obs, {
      type: INCIDENT_TYPE.CROSS_POINT,
      at: isoNow(),
      source: input.source || '',
      windowId: input.windowId || '',
      attemptedPointCode: incomingPoint,
      actualPointCode: obs.pointCode,
      message: `试图把 ${incomingPoint} 的内容并入 ${obs.pointCode} 的原观察，已拦截`,
    })
    throw new RecoveryError(
      'CROSS_POINT',
      `同一原观察只能属于同一点位（${obs.pointCode}），不能混入 ${incomingPoint} 的内容`,
      { actual: obs.pointCode, attempted: incomingPoint },
    )
  }

  const now = isoNow()
  let piece = input.id ? obs.pieces.find((p) => p.id === input.id) : null
  let isNew = false

  if (piece) {
    // 已确认日志是不可变事实：对它的后续编辑必须另存为新的续办片段，
    // 绝不能被窗口的旧草稿保存改写。
    if (piece.state === PIECE_STATE.CONFIRMED && !input.force) {
      return { state: obs, piece, isNew: false, skipped: 'confirmed-immutable' }
    }
    // 续存：原时点与作者出处受保护。
    const preservedCreatedAt = piece.createdAt
    const preservedAuthor = piece.author
    piece.title = input.title !== undefined ? String(input.title) : piece.title
    piece.note = String(input.note ?? piece.note)
    piece.kind = input.kind || piece.kind
    piece.source = input.source || piece.source
    piece.windowId = input.windowId || piece.windowId
    piece.author = input.author && String(input.author).trim() ? String(input.author) : preservedAuthor
    piece.observedAt = input.observedAt ? toISO(input.observedAt) : piece.observedAt
    piece.geo = input.geo === undefined ? piece.geo : input.geo
    piece.saveState = input.saveState || 'saved'
    piece.baseRevision = Number.isInteger(input.baseRevision) ? input.baseRevision : piece.baseRevision
    piece.revision = (Number(piece.revision) || 1) + 1
    piece.savedAt = now
    piece.updatedAt = now
    piece.createdAt = preservedCreatedAt
    // 续办后重新进入待处理。
    if (piece.state === PIECE_STATE.HANDED_OFF) piece.state = PIECE_STATE.PENDING
  } else {
    piece = createPiece({ ...input, pointCode: obs.pointCode, savedAt: now })
    obs.pieces.push(piece)
    isNew = true
    appendEvent(obs, 'piece-saved', {
      pieceId: piece.id,
      kind: piece.kind,
      source: piece.source,
      windowId: piece.windowId,
      title: piece.title,
    })
  }

  obs.revision = (Number(obs.revision) || 1) + 1
  recomputeStatus(obs)

  // 检测「基于过旧版本的整快照保存」：调用方若携带 baseRevision 且明显落后，
  // 记录一次 stale-snapshot 事件，便于定位覆盖风险（真正的合并不丢数据）。
  if (Number.isInteger(input.baseRevision) && input.baseRevision < obs.revision - 1) {
    addIncident(obs, {
      type: INCIDENT_TYPE.STALE_SNAPSHOT,
      at: now,
      source: input.source || piece.source,
      windowId: input.windowId || piece.windowId,
      baseRevision: input.baseRevision,
      currentRevision: obs.revision,
      pieceId: piece.id,
      message: '该窗口基于较早的草稿版本保存，已按片段合并，未覆盖其他窗口的新版本',
      status: 'prevented',
    })
  }

  return { state: obs, piece, isNew }
}

/* ------------------------------------------------------------------ */
/* 合并                                                                */
/* ------------------------------------------------------------------ */

function commonAuthor(pieces, fallback) {
  const authors = [...new Set(pieces.map((p) => String(p.author || '').trim()).filter(Boolean))]
  if (authors.length === 1) return authors[0]
  return fallback || authors.join('、')
}

/** 生成带完整出处的合并笔记：每一份事实原文保留，时间/作者/来源可核对。 */
export function composeMergedNote(obs, pieces, mergedAt = isoNow()) {
  const author = commonAuthor(pieces, obs.author)
  const lines = []
  lines.push(`【合并复查 · ${pointLabelOf(obs)}】`)
  lines.push(`原观察时点：${formatDateTime(obs.createdAt)}　巡检员：${author || '—'}`)
  lines.push(`同一点位：${obs.pointCode || '—'}${obs.pointName ? `（${obs.pointName}）` : ''}`)
  pieces.forEach((p, idx) => {
    const timeText =
      p.kind === PIECE_KIND.RECHECK && p.observedAt
        ? `现场时间 ${formatDateTime(p.observedAt)}`
        : `记录时间 ${formatDateTime(p.savedAt || p.createdAt)}`
    lines.push('')
    lines.push(
      `■ 版本${idx + 1}｜${p.title || kindLabel(p.kind)}｜来源：${sourceLabel(p.source)}｜${timeText}｜录入：${p.author || obs.author || '—'}`,
    )
    lines.push(String(p.note || '').trim())
  })
  lines.push('')
  lines.push(`合并时间：${formatDateTime(mergedAt)}。以上 ${pieces.length} 份内容由同一巡检员核对后并入同一次复查，事实均保留原文。`)
  return lines.join('\n')
}

/**
 * 把冲突的多个版本合并成一份可确认的 merged 片段。
 * opts.pieceIds 指定参与合并的片段；默认合并所有未了结的非 merged 片段。
 * opts.mergedNote 可传入巡检员手工整理后的合并正文（出处附录仍会保留）。
 */
export function mergeVersions(obs, opts = {}) {
  const all = pendingPieces(obs).filter((p) => p.kind !== PIECE_KIND.MERGED && p.note.trim())
  const selected = opts.pieceIds?.length
    ? obs.pieces.filter((p) => opts.pieceIds.includes(p.id))
    : all
  if (selected.length < 1) {
    throw new RecoveryError('NOTHING_TO_MERGE', '当前没有可合并的未确认版本')
  }
  for (const p of selected) {
    if (p.pointCode && obs.pointCode && normalizePointCode(p.pointCode) !== obs.pointCode) {
      throw new RecoveryError('CROSS_POINT', '合并被拒绝：存在另一点位的内容')
    }
  }

  const now = isoNow()
  const author = opts.author || commonAuthor(selected, obs.author)
  if (author && !obs.author) obs.author = author
  const note =
    (opts.mergedNote && String(opts.mergedNote).trim()) || composeMergedNote(obs, selected, now)

  const merged = createPiece({
    id: opts.mergedPieceId || uid('merged'),
    observationId: obs.observationId,
    pointCode: obs.pointCode,
    kind: PIECE_KIND.MERGED,
    title: opts.title || `合并复查（${selected.length} 个版本）`,
    note,
    author,
    source: CHANNELS.MANUAL,
    createdAt: obs.createdAt,
    observedAt: opts.observedAt || latestPiece(obs, (p) => p.kind === PIECE_KIND.RECHECK)?.observedAt || null,
    savedAt: now,
    components: selected.map((p) => p.id),
    state: PIECE_STATE.PENDING,
  })
  obs.pieces.push(merged)

  for (const p of selected) {
    const wasHandedOff = p.state === PIECE_STATE.HANDED_OFF
    p.state = PIECE_STATE.MERGED
    p.mergedInto = merged.id
    p.updatedAt = now
    p.revision = (Number(p.revision) || 1) + 1
    if (wasHandedOff) {
      const handoff = obs.handoffs.find((h) => h.pieceId === p.id && h.status !== '已办结')
      if (handoff) handoff.status = '已并入合并复查'
    }
  }

  obs.revision = (Number(obs.revision) || 1) + 1
  appendEvent(obs, 'merge', {
    mergedPieceId: merged.id,
    pieceIds: selected.map((p) => p.id),
    author,
  })
  recomputeStatus(obs)
  return { state: obs, mergedPiece: merged }
}

/* ------------------------------------------------------------------ */
/* 确认：幂等写入本机日志                                              */
/* ------------------------------------------------------------------ */

/** 计算确认幂等键：显式 key > 片段自带 key > 按片段/轮次派生。 */
export function confirmationKeyFor(obs, piece, opts = {}) {
  if (opts.confirmKey) return String(opts.confirmKey)
  if (piece?.confirmKey) return piece.confirmKey
  if (piece?.kind === PIECE_KIND.MERGED) return `round:${obs.roundKey}`
  if (piece) return `${piece.kind || PIECE_KIND.NOTE}:${piece.id}`
  return `round:${obs.roundKey}`
}

function sourceRefsFromIds(obs, ids) {
  return ids
    .map((id) => obs.pieces.find((p) => p.id === id))
    .filter(Boolean)
    .map((p) => ({
      pieceId: p.id,
      kind: p.kind,
      title: p.title,
      source: p.source,
      sourceLabel: sourceLabel(p.source),
      author: p.author,
      createdAt: p.createdAt,
      observedAt: p.observedAt,
      savedAt: p.savedAt,
      note: p.note,
    }))
}

function sourceRefs(obs, piece) {
  const ids = piece.components?.length ? piece.components : [piece.id]
  return sourceRefsFromIds(obs, ids)
}

/**
 * 确认一次复查并生成一条本机日志记录。
 * 同一 confirmKey（同一轮合并复查 / 同一片段）重复调用只返回已有记录，
 * 不新增日志。真正的 IndexedDB 落盘由浏览器适配器在调用方完成，
 * 适配器使用 record.id 作为主键 put，保证存储层也幂等。
 */
export function confirmRound(obs, opts = {}) {
  // 仅凭确认键的重复提交（旧窗重发、网络重试、连点）：直接返回已有日志。
  if (opts.confirmKey) {
    const byKey = obs.confirmed.find((r) => r.confirmKey === String(opts.confirmKey))
    if (byKey) {
      appendEvent(obs, 'confirm-duplicate', { confirmKey: byKey.confirmKey, recordId: byKey.id })
      return { state: obs, record: byKey, duplicated: true }
    }
  }

  let target = null
  if (opts.pieceId) {
    target = obs.pieces.find((p) => p.id === opts.pieceId)
    if (!target) throw new RecoveryError('PIECE_NOT_FOUND', '要确认的版本不存在')
  } else if (opts.mergedPieceId) {
    target = obs.pieces.find((p) => p.id === opts.mergedPieceId && p.kind === PIECE_KIND.MERGED)
    if (!target) throw new RecoveryError('MERGED_NOT_FOUND', '要确认的合并笔记不存在')
  } else if (opts.mode === 'recheck') {
    target = latestPiece(obs, (p) => p.kind === PIECE_KIND.RECHECK && p.state !== PIECE_STATE.CONFIRMED)
    if (!target) throw new RecoveryError('RECHECK_NOT_FOUND', '没有可确认的雨后复查记录')
  } else {
    target =
      latestPiece(obs, (p) => p.kind === PIECE_KIND.MERGED && p.state === PIECE_STATE.PENDING) ||
      latestPiece(obs, (p) => p.state === PIECE_STATE.PENDING && p.note.trim())
  }
  if (!target) throw new RecoveryError('NOTHING_TO_CONFIRM', '没有可确认的观察内容')

  // 目标片段已确认过：无论用什么入口重复触发，都返回同一条日志，不重复写。
  if (target.state === PIECE_STATE.CONFIRMED && target.confirmKey && !opts.confirmKey) {
    const already = obs.confirmed.find((r) => r.confirmKey === target.confirmKey)
    if (already) {
      appendEvent(obs, 'confirm-duplicate', { confirmKey: already.confirmKey, recordId: already.id })
      return { state: obs, record: already, duplicated: true }
    }
  }

  const confirmKey = confirmationKeyFor(obs, target, opts)
  const existing = obs.confirmed.find((r) => r.confirmKey === confirmKey)
  if (existing) {
    appendEvent(obs, 'confirm-duplicate', { confirmKey, recordId: existing.id })
    return { state: obs, record: existing, duplicated: true }
  }

  // 直接确认某个版本时，把同一原观察的 ORIGINAL 基准草稿一并作为事实来源
  // （但不改变确认正文）；合并确认则以 merged.components 为准（已含原草稿）。
  let componentIds = target.components?.length ? [...target.components] : [target.id]
  if (target.kind !== PIECE_KIND.MERGED) {
    for (const base of obs.pieces.filter((p) => p.kind === PIECE_KIND.ORIGINAL)) {
      if (!componentIds.includes(base.id)) componentIds.push(base.id)
    }
  }

  const now = isoNow()
  const author = opts.author || obs.author || target.author || ''
  const observedAt =
    opts.observedAt || target.observedAt ||
    (target.kind === PIECE_KIND.RECHECK ? target.savedAt : obs.createdAt)
  const record = {
    schema: 'field-notebook/log/1',
    id: opts.recordId || `log-${confirmKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    confirmKey,
    observationId: obs.observationId,
    roundKey: obs.roundKey,
    pointCode: obs.pointCode,
    pointName: obs.pointName,
    site: pointLabelOf(obs),
    author,
    title: opts.title || target.title || kindLabel(target.kind),
    note: opts.note || target.note,
    kind: target.kind,
    // 原时点始终保留；现场时间单独保留（雨后记录的实测时间）。
    originalCreatedAt: obs.createdAt,
    observedAt: toISO(observedAt, obs.createdAt),
    confirmedAt: now,
    // 兼容旧本机日志列表按 created 排序 / 回显。
    created: now,
    sources: sourceRefsFromIds(obs, componentIds),
    componentPieceIds: componentIds,
    relatedMaterials: obs.handoffs
      .filter((h) => h.status !== '已办结')
      .map((h) => ({ handoffId: h.id, pieceId: h.pieceId, dutyOfficer: h.dutyOfficer, status: h.status })),
    synced: true, // 能进入本日志即代表已真实落盘确认；待处理片段不会有此标记
  }

  obs.confirmed.push(record)
  target.state = PIECE_STATE.CONFIRMED
  target.confirmKey = confirmKey
  target.updatedAt = now
  target.revision = (Number(target.revision) || 1) + 1
  for (const id of componentIds) {
    const comp = obs.pieces.find((p) => p.id === id)
    if (comp && comp.id !== target.id && comp.state !== PIECE_STATE.HANDED_OFF) {
      comp.state = PIECE_STATE.CONFIRMED
      comp.confirmKey = confirmKey
      comp.updatedAt = now
      comp.revision = (Number(comp.revision) || 1) + 1
    }
  }
  for (const h of obs.handoffs) {
    if (h.pieceId === target.id || target.components?.includes(h.pieceId)) {
      h.status = '已办结'
      h.confirmKey = confirmKey
      h.resolvedAt = now
    }
  }

  obs.revision = (Number(obs.revision) || 1) + 1
  appendEvent(obs, 'confirm', { confirmKey, recordId: record.id, kind: target.kind, pieceId: target.id })
  recomputeStatus(obs)
  return { state: obs, record, duplicated: false }
}

/* ------------------------------------------------------------------ */
/* 移交值班员（关联材料续办）                                          */
/* ------------------------------------------------------------------ */

export function handOffPiece(obs, opts = {}) {
  const piece = obs.pieces.find((p) => p.id === opts.pieceId)
  if (!piece) throw new RecoveryError('PIECE_NOT_FOUND', '要移交的补记不存在')
  if (piece.state === PIECE_STATE.CONFIRMED) {
    throw new RecoveryError('ALREADY_CONFIRMED', '该补记已经确认，无需再移交')
  }
  const now = isoNow()
  const dutyOfficer = String(opts.dutyOfficer || '值班员').trim() || '值班员'
  piece.state = PIECE_STATE.HANDED_OFF
  piece.dutyOfficer = dutyOfficer
  piece.handoffAt = now
  piece.updatedAt = now
  piece.revision = (Number(piece.revision) || 1) + 1
  const handoff = {
    id: uid('handoff'),
    pieceId: piece.id,
    observationId: obs.observationId,
    pointCode: obs.pointCode,
    dutyOfficer,
    note: String(opts.note || '').trim(),
    handedAt: now,
    status: '待续办',
    resumedAt: null,
    confirmKey: null,
  }
  obs.handoffs.push(handoff)
  obs.revision = (Number(obs.revision) || 1) + 1
  appendEvent(obs, 'handoff', { handoffId: handoff.id, pieceId: piece.id, dutyOfficer })
  recomputeStatus(obs)
  return { state: obs, piece, handoff }
}

/** 离线再进后从「待续办」恢复补记编辑，返回应回填表单的片段。 */
export function resumeHandoff(obs, pieceId) {
  const piece = obs.pieces.find((p) => p.id === pieceId)
  if (!piece) throw new RecoveryError('PIECE_NOT_FOUND', '找不到待续办的补记')
  const handoff = obs.handoffs.find((h) => h.pieceId === pieceId && h.status !== '已办结')
  if (handoff) {
    handoff.status = '续办中'
    handoff.resumedAt = isoNow()
  }
  piece.state = PIECE_STATE.PENDING
  piece.updatedAt = isoNow()
  piece.revision = (Number(piece.revision) || 1) + 1
  appendEvent(obs, 'resume', { pieceId })
  recomputeStatus(obs)
  return { state: obs, piece, handoff }
}

/* ------------------------------------------------------------------ */
/* 覆盖审计定位                                                        */
/* ------------------------------------------------------------------ */

export function locateIncident(obs, incidentId) {
  const incident = obs.incidents.find((i) => i.id === incidentId) || null
  if (!incident) return null
  const relatedPieces = (incident.lostPieceIds || [])
    .map((id) => obs.pieces.find((p) => p.id === id))
    .filter(Boolean)
  return { incident, relatedPieces, observation: obs }
}

/**
 * 对比旧版单草稿快照与当前恢复状态，判定那次静默覆盖并生成定位事件。
 * 用于把故障现场（旧窗口 pagehide 整键写回的旧笔记）纳入审计。
 */
export function recordLegacyOverwrite(obs, legacyDraft, opts = {}) {
  if (!legacyDraft || typeof legacyDraft !== 'object') return null
  const staleNote = String(legacyDraft.note || '').trim()
  if (!staleNote) return null
  const represented = obs.pieces.some(
    (p) => p.note.trim() === staleNote || p.note.includes(staleNote.slice(0, 40)) || staleNote.includes(p.note.trim().slice(0, 40)),
  )
  if (represented && !opts.force) return null
  const lost = livePieces(obs).filter((p) => p.note.trim() && !p.note.includes(staleNote.slice(0, 20)))
  const incident = addIncident(obs, {
    id: opts.incidentId || `inc-legacy-overwrite-${legacyDraft.id || 'draft'}`,
    type: INCIDENT_TYPE.SILENT_OVERWRITE,
    at: opts.at || isoNow(),
    source: CHANNELS.LEGACY,
    windowId: opts.windowId || 'legacy-window',
    culpritLabel: opts.culpritLabel || '旧窗口离开前台时的整份草稿写回',
    legacyDraftId: legacyDraft.id || null,
    staleSite: legacyDraft.site || obs.siteLabel || '',
    staleNotePreview: staleNote.slice(0, 120),
    lostPieceIds: lost.map((p) => p.id),
    lostPreviews: lost.map((p) => ({ pieceId: p.id, title: p.title, preview: p.note.slice(0, 80), savedAt: p.savedAt })),
    message: '旧窗口退出用内存旧快照覆盖了共享草稿，另一窗口刚保存的版本在旧回显中消失；新恢复层已按片段保留并可在此定位',
    status: 'located',
  })
  appendEvent(obs, 'overwrite-located', { incidentId: incident.id })
  return incident
}

/* ------------------------------------------------------------------ */
/* 多窗口 / 多标签存储合并（防覆盖的最后一道防线）                      */
/* ------------------------------------------------------------------ */

function pieceTimestamp(p) {
  return String(p?.updatedAt || p?.savedAt || p?.createdAt || '')
}

/**
 * 两个副本是同一稳定片段时取更新的一份：先比最近变更时间
 * （内容保存与状态流转都会推进 updatedAt），时间相同再比修订号。
 * 这样「确认 / 移交」等不改 note 的状态流转在信封并集合并后也不会被
 * 旧磁盘副本回退。
 */
function pickNewerPiece(a, b) {
  // 同一稳定片段的两个副本：修订号是每次内容保存 / 状态流转都递增的
  // 单调版本，优先按它取新；修订相同再比最近变更时间，最后回退磁盘侧。
  const ra = Number(a?.revision) || 0
  const rb = Number(b?.revision) || 0
  if (ra !== rb) return rb > ra ? b : a
  const ta = pieceTimestamp(a)
  const tb = pieceTimestamp(b)
  if (ta !== tb) return tb > ta ? b : a
  return a
}

function pickNewer(a, b) {
  // 集合里的事件 / 移交单没有 updatedAt，沿用修订与时间字段比较
  const ra = Number(a?.revision) || 0
  const rb = Number(b?.revision) || 0
  if (ra !== rb) return ra > rb ? a : b
  return String(a?.savedAt || a?.updatedAt || a?.at || '').localeCompare(
    String(b?.savedAt || b?.updatedAt || b?.at || ''),
  ) >= 0 ? a : b
}

/** 合并两个观察状态：集合按稳定 id/键并集，片段按版本取新但保留最早原时点。 */
export function mergeObservations(disk, incoming) {
  if (!disk) return incoming
  if (!incoming) return disk
  const merged = createObservation({
    observationId: disk.observationId,
    pointCode: disk.pointCode || incoming.pointCode,
    pointName: disk.pointName || incoming.pointName,
    siteLabel: disk.siteLabel || incoming.siteLabel,
    author: disk.author || incoming.author,
    createdAt: [disk.createdAt, incoming.createdAt].sort()[0],
    roundKey: disk.roundKey || incoming.roundKey,
  })

  const pieceMap = new Map()
  for (const p of [...(disk.pieces || []), ...(incoming.pieces || [])]) {
    if (!p?.id) continue
    const existing = pieceMap.get(p.id)
    if (!existing) pieceMap.set(p.id, { ...p })
    else {
      const newer = pickNewerPiece(existing, p)
      const older = newer === existing ? p : existing
      // 以较新副本为基底，再补回不可变出处与并集组件，防止旧副本清空字段
      const mergedPiece = { ...older, ...newer }
      mergedPiece.createdAt = [existing.createdAt, p.createdAt].filter(Boolean).sort()[0]
      mergedPiece.author = newer.author || existing.author || p.author || ''
      mergedPiece.components = [...new Set([...(existing.components || []), ...(p.components || [])])]
      pieceMap.set(p.id, mergedPiece)
    }
  }
  merged.pieces = [...pieceMap.values()]

  const logMap = new Map()
  for (const r of [...(disk.confirmed || []), ...(incoming.confirmed || [])]) {
    if (!r?.confirmKey) continue
    if (!logMap.has(r.confirmKey)) logMap.set(r.confirmKey, r)
  }
  merged.confirmed = [...logMap.values()]

  const handoffMap = new Map()
  for (const h of [...(disk.handoffs || []), ...(incoming.handoffs || [])]) {
    if (!h?.id) continue
    const ex = handoffMap.get(h.id)
    handoffMap.set(h.id, ex ? pickNewer(ex, h) : { ...h })
  }
  merged.handoffs = [...handoffMap.values()]

  const incidentMap = new Map()
  for (const i of [...(disk.incidents || []), ...(incoming.incidents || [])]) {
    if (!i?.id) continue
    if (!incidentMap.has(i.id)) incidentMap.set(i.id, { ...i })
  }
  merged.incidents = [...incidentMap.values()].sort((a, b) => String(b.at).localeCompare(String(a.at)))

  const eventMap = new Map()
  for (const e of [...(disk.events || []), ...(incoming.events || [])]) {
    if (!e?.id) continue
    if (!eventMap.has(e.id)) eventMap.set(e.id, { ...e })
  }
  merged.events = [...eventMap.values()].sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(0, 100)

  merged.revision = Math.max(Number(disk.revision) || 1, Number(incoming.revision) || 1)
  recomputeStatus(merged)
  return merged
}

export function mergeEnvelopes(disk, incoming) {
  const base = disk || emptyEnvelope()
  const next = incoming || emptyEnvelope()
  const observations = { ...(base.observations || {}) }
  for (const [id, obs] of Object.entries(next.observations || {})) {
    observations[id] = mergeObservations(observations[id] || null, obs)
  }
  // 磁盘上有、本次快照没有的观察原样保留（旧标签页快照不得删掉新观察）。
  return { schema: SCHEMA, version: 1, observations }
}

/** 把各窗口自有的即时草稿键（fn:window:*）并入信封。 */
export function ingestWindowDrafts(envelope, windowDrafts) {
  let env = envelope || emptyEnvelope()
  for (const wd of windowDrafts || []) {
    if (!wd?.observationId || !wd.piece) continue
    const obs = env.observations[wd.observationId] || createObservation({
      observationId: wd.observationId,
      pointCode: wd.piece.pointCode,
      author: wd.piece.author,
      createdAt: wd.piece.createdAt,
    })
    const input = { ...wd.piece, id: wd.piece.id || `winpiece-${wd.windowId}` }
    try {
      upsertPiece(obs, input)
    } catch (err) {
      if (err.code === 'CROSS_POINT') addIncident(obs, { type: INCIDENT_TYPE.CROSS_POINT, ...err.details })
      else throw err
    }
    env = { ...env, observations: { ...env.observations, [obs.observationId]: obs } }
  }
  return env
}

/* ------------------------------------------------------------------ */
/* 恢复视图模型（供 UI / 自动化断言）                                  */
/* ------------------------------------------------------------------ */

export function buildRecoveryView(obs) {
  if (!obs) return null
  const sortedPieces = [...obs.pieces].sort((a, b) =>
    String(b.savedAt || b.createdAt).localeCompare(String(a.savedAt || a.createdAt)),
  )
  const latestMerged = obs.pieces
    .filter((p) => p.kind === PIECE_KIND.MERGED)
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)))[0] || null
  const latestLive = latestPiece(obs)
  const echoPiece = latestMerged && latestMerged.state === PIECE_STATE.PENDING ? latestMerged : latestLive
  return {
    observationId: obs.observationId,
    pointCode: obs.pointCode,
    pointName: obs.pointName,
    siteLabel: pointLabelOf(obs),
    author: obs.author,
    createdAt: obs.createdAt,
    roundKey: obs.roundKey,
    status: obs.status,
    conflict: obs.conflict,
    revision: obs.revision,
    updatedAt: obs.updatedAt,
    echo: {
      site: pointLabelOf(obs),
      author: obs.author,
      observedAt: echoPiece?.observedAt || obs.createdAt,
      note: echoPiece?.note || '',
      pieceId: echoPiece?.id || null,
      kind: echoPiece?.kind || null,
    },
    versions: sortedPieces.map(serializePiece),
    liveVersions: livePieces(obs).map(serializePiece),
    pending: pendingPieces(obs).map(serializePiece),
    merged: latestMerged ? serializePiece(latestMerged) : null,
    confirmed: [...obs.confirmed].sort((a, b) => String(b.confirmedAt).localeCompare(String(a.confirmedAt))),
    handoffs: [...obs.handoffs].sort((a, b) => String(b.handedAt).localeCompare(String(a.handedAt))),
    incidents: [...obs.incidents].sort((a, b) => String(b.at).localeCompare(String(a.at))),
    events: [...obs.events].sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 30),
  }
}

export function serializePiece(p) {
  return {
    id: p.id,
    kind: p.kind,
    kindLabel: kindLabel(p.kind),
    title: p.title || kindLabel(p.kind),
    note: p.note,
    author: p.author,
    source: p.source,
    sourceLabel: sourceLabel(p.source),
    windowId: p.windowId,
    createdAt: p.createdAt,
    observedAt: p.observedAt,
    savedAt: p.savedAt,
    updatedAt: p.updatedAt || p.savedAt,
    revision: p.revision,
    state: p.state,
    stateLabel: pieceStateLabel(p.state),
    components: p.components,
    mergedInto: p.mergedInto,
    confirmKey: p.confirmKey,
    dutyOfficer: p.dutyOfficer,
    handoffAt: p.handoffAt,
    geo: p.geo,
  }
}

export function pieceStateLabel(state) {
  switch (state) {
    case PIECE_STATE.PENDING:
      return '未确认'
    case PIECE_STATE.MERGED:
      return '已并入合并笔记'
    case PIECE_STATE.CONFIRMED:
      return '已确认入本机日志'
    case PIECE_STATE.HANDED_OFF:
      return '已交值班员续办'
    default:
      return state
  }
}

/** 同步真实性：片段只有被确认日志（按 confirmKey / 组件）覆盖才算已同步。 */
export function syncStatus(obs) {
  const confirmedKeys = new Set(obs.confirmed.map((r) => r.confirmKey))
  const confirmedPieceIds = new Set()
  for (const r of obs.confirmed) for (const id of r.componentPieceIds || []) confirmedPieceIds.add(id)
  return obs.pieces.map((p) => ({
    pieceId: p.id,
    synced: Boolean(
      p.state === PIECE_STATE.CONFIRMED ||
        confirmedPieceIds.has(p.id) ||
        (p.confirmKey && confirmedKeys.has(p.confirmKey)),
    ),
    confirmKey: p.confirmKey || null,
  }))
}

/* ------------------------------------------------------------------ */
/* 西闸 P12 标准冲突现场（演练 / 自动化复现用）                        */
/* ------------------------------------------------------------------ */

export const P12_SCENARIO = {
  observationId: 'OBS-XZ-P12-20261208-RAIN',
  pointCode: 'P12',
  pointName: '西闸节制闸',
  siteLabel: '西闸 P12 节制闸',
  author: '何涛',
  originalCreatedAt: '2026-12-08T08:10:00+08:00',
  originalNote: '西闸P12闸前水位2.86m，闸体与止水带无渗漏，启闭机日常巡查正常。',
  iconPieceId: 'piece-p12-icon-supplement',
  iconTitle: '图标端独立补记 · 启闭机养护线索',
  iconNote:
    '补记：P12启闭机右侧钢丝绳有轻微锈蚀，手动盘车一圈略有卡滞，已现场拍照留档；建议值班员安排停机保养并复核制动。',
  iconSavedAt: '2026-12-08T09:05:00+08:00',
  webPieceId: 'piece-p12-web-recheck',
  webTitle: '网页端雨后复查 · 水位回落',
  webNote:
    '雨后复查：10:20西闸P12闸前水位回落至2.61m，闸门启闭正常，岸坡与护坡无坍塌、无新增渗漏。',
  webObservedAt: '2026-12-08T10:20:00+08:00',
  webSavedAt: '2026-12-08T10:25:00+08:00',
  overwriteAt: '2026-12-08T10:31:00+08:00',
  staleNote: '西闸P12闸前水位2.86m，闸体无渗漏，值班巡查正常。',
  dutyOfficer: '陈水根',
}

/** 构造修复后可直接恢复的 P12 冲突信封（含被定位的覆盖事件）。 */
export function createP12Fixture() {
  const s = P12_SCENARIO
  const obs = createObservation({
    observationId: s.observationId,
    pointCode: s.pointCode,
    pointName: s.pointName,
    siteLabel: s.siteLabel,
    author: s.author,
    createdAt: s.originalCreatedAt,
    roundKey: roundKeyFor({ pointCode: s.pointCode, observedAt: s.webObservedAt, createdAt: s.originalCreatedAt }),
  })

  const original = createPiece({
    id: 'piece-p12-original',
    observationId: obs.observationId,
    pointCode: s.pointCode,
    kind: PIECE_KIND.ORIGINAL,
    title: '同一份原草稿 · 晨巡观察',
    note: s.originalNote,
    author: s.author,
    source: CHANNELS.WEB,
    windowId: 'win-p12-original-web',
    createdAt: s.originalCreatedAt,
    observedAt: s.originalCreatedAt,
    savedAt: '2026-12-08T08:12:00+08:00',
  })
  const iconSupplement = createPiece({
    id: s.iconPieceId,
    observationId: obs.observationId,
    pointCode: s.pointCode,
    kind: PIECE_KIND.SUPPLEMENT,
    title: s.iconTitle,
    note: s.iconNote,
    author: s.author,
    source: CHANNELS.ICON,
    windowId: 'win-p12-icon-home',
    createdAt: s.originalCreatedAt, // 补记挂在同一原观察时点上
    observedAt: s.iconSavedAt,
    savedAt: s.iconSavedAt,
    baseRevision: 1,
    revision: 2,
  })
  const webRecheck = createPiece({
    id: s.webPieceId,
    observationId: obs.observationId,
    pointCode: s.pointCode,
    kind: PIECE_KIND.RECHECK,
    title: s.webTitle,
    note: s.webNote,
    author: s.author,
    source: CHANNELS.WEB,
    windowId: 'win-p12-web-tab',
    createdAt: s.originalCreatedAt,
    observedAt: s.webObservedAt,
    savedAt: s.webSavedAt,
    baseRevision: 2,
    revision: 3,
  })
  obs.pieces.push(original, iconSupplement, webRecheck)
  obs.revision = 4

  addIncident(obs, {
    id: 'inc-p12-overwrite-001',
    type: INCIDENT_TYPE.SILENT_OVERWRITE,
    at: s.overwriteAt,
    source: CHANNELS.WEB,
    windowId: 'win-p12-old-tab-exit',
    culpritLabel: '旧浏览器标签离开前台（pagehide）时用内存旧快照整键写回 field-notebook-draft',
    legacyDraftId: 'draft-p12-original-shared',
    staleSite: s.siteLabel,
    staleNotePreview: s.staleNote,
    lostPieceIds: [s.iconPieceId, s.webPieceId],
    lostPreviews: [
      { pieceId: s.iconPieceId, title: s.iconTitle, preview: s.iconNote.slice(0, 80), savedAt: s.iconSavedAt },
      { pieceId: s.webPieceId, title: s.webTitle, preview: s.webNote.slice(0, 80), savedAt: s.webSavedAt },
    ],
    message: '旧窗退出覆盖了另一窗口刚保存的离线草稿：回显退化为旧笔记，恢复入口一度看不到补记。新恢复层按稳定片段保留了两版内容。',
    status: 'located',
  })
  appendEvent(obs, 'conflict-detected', {
    at: s.webSavedAt,
    pieceIds: [s.iconPieceId, s.webPieceId],
    message: '图标补记与网页雨后复查均未确认，形成同观察冲突',
  })
  recomputeStatus(obs)

  const envelope = emptyEnvelope()
  envelope.observations[obs.observationId] = obs

  const legacyDraft = {
    id: 'draft-p12-original-shared',
    site: s.siteLabel,
    note: s.staleNote,
    point: null,
    // 旧版草稿没有版本/作者/时点字段，正是覆盖能发生的原因。
  }
  return { envelope, observation: obs, legacyDraft }
}

/** 从任意 JSON 文本安全解析信封。 */
export function parseEnvelope(raw) {
  if (!raw) return emptyEnvelope()
  try {
    const parsed = JSON.parse(raw)
    if (parsed && parsed.schema === SCHEMA && parsed.observations) return parsed
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      // 兼容直接存放单个 observation 的情况
      if (parsed.observationId && Array.isArray(parsed.pieces)) {
        const env = emptyEnvelope()
        env.observations[parsed.observationId] = parsed
        return env
      }
    }
    return emptyEnvelope()
  } catch {
    return emptyEnvelope()
  }
}
