/**
 * 西闸 P12 两窗离线草稿覆盖 —— 恢复/合并/确认/移交/幂等/点位隔离 规则测试。
 * 直接测试 public/desk/recovery-core.js 的纯逻辑（与 /desk 页面运行时同一份核心）。
 */
import { describe, expect, it } from 'vitest'
import {
  CHANNELS,
  PIECE_KIND,
  PIECE_STATE,
  P12_SCENARIO as S,
  RecoveryError,
  createP12Fixture,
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
  syncStatus,
  recordLegacyOverwrite,
  normalizePointCode,
  composeMergedNote,
  parseEnvelope,
  formatDateTime,
  toDateTimeLocalValue,
} from '../public/desk/recovery-core.js'

function freshP12() {
  return createP12Fixture()
}

describe('西闸 P12 冲突现场夹具', () => {
  it('同一份原观察下保留图标补记与网页雨后复查两份事实', () => {
    const { observation: obs } = freshP12()
    expect(obs.pointCode).toBe('P12')
    expect(obs.author).toBe(S.author)
    const icon = obs.pieces.find((p) => p.id === S.iconPieceId)!
    const web = obs.pieces.find((p) => p.id === S.webPieceId)!
    expect(icon.kind).toBe(PIECE_KIND.SUPPLEMENT)
    expect(icon.source).toBe(CHANNELS.ICON)
    expect(icon.note).toContain('钢丝绳')
    expect(icon.note).toContain('卡滞')
    expect(web.kind).toBe(PIECE_KIND.RECHECK)
    expect(web.source).toBe(CHANNELS.WEB)
    expect(web.note).toContain('2.61m')
    expect(new Date(web.observedAt).toISOString()).toBe(new Date(S.webObservedAt).toISOString())
    // 两份都挂在同一原观察、同一点位、同一巡检员
    expect(icon.observationId).toBe(obs.observationId)
    expect(web.observationId).toBe(obs.observationId)
    expect(icon.author).toBe(web.author)
    expect(obs.status).toBe('conflict')
    // 冲突触发者是图标补记与网页复查两个新增版本（原草稿为基准上下文）
    expect(obs.conflict?.pieceIds).toHaveLength(2)
    expect(obs.conflict?.pieceIds).toEqual(expect.arrayContaining([S.iconPieceId, S.webPieceId]))
  })

  it('记录了旧窗静默覆盖事件并指明丢失版本', () => {
    const { observation: obs, legacyDraft } = freshP12()
    const inc = obs.incidents.find((i) => i.id === 'inc-p12-overwrite-001')!
    expect(inc.type).toBe('silent-overwrite')
    expect(inc.lostPieceIds).toContain(S.iconPieceId)
    expect(inc.lostPieceIds).toContain(S.webPieceId)
    expect(legacyDraft.note).toBe(S.staleNote)
    expect(legacyDraft.note).not.toContain('钢丝绳')
  })

  it('点位编号归一化', () => {
    expect(normalizePointCode('西闸 P12')).toBe('P12')
    expect(normalizePointCode('西闸P12')).toBe('P12')
    expect(normalizePointCode('p-12')).toBe('P12')
    expect(normalizePointCode('XZ-P12')).toBe('XZ-P12')
  })
})

describe('保存防覆盖：片段 upsert 与信封并集合并', () => {
  it('旧快照信封与新信封合并时不会丢掉另一窗口的新片段', () => {
    const { envelope } = freshP12()
    // 模拟旧窗口早就加载了只有原草稿的旧状态，退出时整信封写回
    const staleEnv = parseEnvelope(JSON.stringify({
      schema: 'field-notebook-recovery/1',
      version: 1,
      observations: {
        [S.observationId]: createObservation({
          observationId: S.observationId,
          pointCode: 'P12',
          author: S.author,
          createdAt: S.originalCreatedAt,
        }),
      },
    }))
    const staleObs = staleEnv.observations[S.observationId]
    upsertPiece(staleObs, {
      id: 'piece-p12-original',
      observationId: S.observationId,
      pointCode: 'P12',
      kind: PIECE_KIND.ORIGINAL,
      note: S.staleNote,
      author: S.author,
      source: CHANNELS.WEB,
      createdAt: S.originalCreatedAt,
    })
    staleObs.revision = 1

    const merged = mergeEnvelopes(staleEnv, envelope)
    const obs = merged.observations[S.observationId]
    const ids = obs.pieces.map((p) => p.id)
    expect(ids).toContain(S.iconPieceId)
    expect(ids).toContain(S.webPieceId)
    expect(ids).toContain('piece-p12-original')
    const icon = obs.pieces.find((p) => p.id === S.iconPieceId)!
    expect(icon.note).toContain('钢丝绳') // 新笔记原样保留
  })

  it('两个窗口各自的即时草稿键可并摄入同一观察', () => {
    const env = createP12Fixture().envelope
    const merged = ingestWindowDrafts(env, [
      {
        windowId: 'win-icon-new',
        channel: CHANNELS.ICON,
        observationId: S.observationId,
        piece: createPiece({
          id: 'winpiece-icon-live',
          observationId: S.observationId,
          pointCode: 'P12',
          kind: PIECE_KIND.SUPPLEMENT,
          title: '图标窗口离开前的最新补记',
          note: '补记追加：钢丝绳润滑后盘车顺畅。',
          author: S.author,
          source: CHANNELS.ICON,
        }),
      },
      {
        windowId: 'win-web-live',
        channel: CHANNELS.WEB,
        observationId: S.observationId,
        piece: createPiece({
          id: 'winpiece-web-live',
          observationId: S.observationId,
          pointCode: 'P12',
          kind: PIECE_KIND.RECHECK,
          title: '网页窗口离开前的复查',
          note: '复查补充：11:00 水位 2.58m。',
          author: S.author,
          source: CHANNELS.WEB,
        }),
      },
    ])
    const obs = merged.observations[S.observationId]
    expect(obs.pieces.some((p) => p.id === 'winpiece-icon-live')).toBe(true)
    expect(obs.pieces.some((p) => p.id === 'winpiece-web-live')).toBe(true)
    expect(obs.status).toBe('conflict')
  })

  it('离开前台续存保留原时点与作者，只推进修订和保存时间', () => {
    const { observation: obs } = freshP12()
    const icon = obs.pieces.find((p) => p.id === S.iconPieceId)!
    const originalCreatedAt = icon.createdAt
    const originalAuthor = icon.author
    const before = Date.parse(icon.savedAt)
    // 模拟 pagehide：表单里作者字段为空、内容有微调
    const { piece } = upsertPiece(obs, {
      id: S.iconPieceId,
      observationId: S.observationId,
      pointCode: 'P12',
      kind: PIECE_KIND.SUPPLEMENT,
      title: icon.title,
      note: `${S.iconNote}（离开前台自动保存）`,
      author: '',
      source: CHANNELS.ICON,
      windowId: icon.windowId,
      baseRevision: 4,
    })
    expect(piece.createdAt).toBe(originalCreatedAt)
    expect(piece.author).toBe(originalAuthor)
    expect(piece.note).toContain('离开前台自动保存')
    expect(piece.revision).toBeGreaterThan(2)
    expect(Date.parse(piece.savedAt)).toBeGreaterThanOrEqual(before)
  })

  it('已确认片段不可被旧窗口保存改写', () => {
    const { observation: obs } = freshP12()
    const { mergedPiece } = mergeVersions(obs)
    confirmRound(obs, { mergedPieceId: mergedPiece.id })
    const stale = upsertPiece(obs, {
      id: mergedPiece.id,
      observationId: S.observationId,
      pointCode: 'P12',
      note: '旧窗口的过期内容试图覆盖',
      author: S.author,
      source: CHANNELS.WEB,
    })
    expect(stale.skipped).toBe('confirmed-immutable')
    expect(obs.confirmed[0].note).toContain('钢丝绳')
    expect(obs.confirmed[0].note).toContain('2.61m')
  })
})

describe('点位隔离', () => {
  it('同一原观察保存另一点位内容被拒绝并记录跨点事件', () => {
    const { observation: obs } = freshP12()
    expect(() =>
      upsertPiece(obs, {
        observationId: S.observationId,
        pointCode: 'PT-DH-03',
        kind: PIECE_KIND.NOTE,
        note: '东湖排涝站的内容',
        author: S.author,
        source: CHANNELS.WEB,
      }),
    ).toThrowError(RecoveryError)
    try {
      upsertPiece(obs, {
        observationId: S.observationId,
        pointCode: 'PT-DH-03',
        note: 'x',
      })
      throw new Error('should have thrown')
    } catch (err) {
      expect(err.code).toBe('CROSS_POINT')
    }
    expect(obs.incidents.some((i) => i.type === 'cross-point')).toBe(true)
    // P12 原有片段不受影响
    expect(obs.pieces.length).toBe(3)
  })

  it('合并时混入另一点位片段同样拒绝', () => {
    const obs = createObservation({ observationId: 'o1', pointCode: 'P12', author: S.author })
    upsertPiece(obs, { id: 'a', observationId: 'o1', pointCode: 'P12', kind: PIECE_KIND.SUPPLEMENT, note: 'P12 补记' })
    // 直接注入一个绕过保存守卫的异点片段（模拟旧数据/旧快照带入）
    obs.pieces.push(createPiece({
      id: 'b', observationId: 'o1', pointCode: 'PT-99', kind: PIECE_KIND.NOTE, note: '别的点位',
    }))
    expect(() => mergeVersions(obs, { pieceIds: ['a', 'b'] })).toThrowError(/另一点位|CROSS_POINT/)
  })
})

describe('路径一：合并两版为一次复查并共同提交', () => {
  it('合并笔记逐字保留两版事实与出处，冲突解除', () => {
    const { observation: obs } = freshP12()
    const { mergedPiece } = mergeVersions(obs)
    expect(mergedPiece.kind).toBe(PIECE_KIND.MERGED)
    expect(mergedPiece.components).toEqual(expect.arrayContaining([S.iconPieceId, S.webPieceId]))
    const note = mergedPiece.note
    expect(note).toContain(S.iconNote.trim())
    expect(note).toContain(S.webNote.trim())
    expect(note).toContain('桌面图标窗口')
    expect(note).toContain('浏览器标签窗口')
    expect(note).toContain('2026-12-08 10:20') // 雨后现场时间
    expect(note).toContain(S.author)
    expect(obs.conflict).toBeNull()
    expect(obs.status).toBe('merged-ready')
    expect(composeMergedNote(obs, obs.pieces.filter((p) => p.components?.length))).toContain('合并复查')
  })

  it('合并确认只写一条本机日志，重复确认幂等', () => {
    const { observation: obs } = freshP12()
    const { mergedPiece } = mergeVersions(obs)
    const first = confirmRound(obs, { mergedPieceId: mergedPiece.id })
    expect(first.duplicated).toBe(false)
    expect(obs.confirmed).toHaveLength(1)
    const record = first.record
    expect(record.confirmKey).toBe(`round:P12|${new Date(S.webObservedAt).toISOString().slice(0, 10)}`)
    expect(record.id).toBe(`log-${record.confirmKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`)
    expect(record.note).toContain('钢丝绳')
    expect(record.note).toContain('2.61m')
    expect(record.author).toBe(S.author)
    // 原时点与现场时间分别保留
    expect(new Date(record.originalCreatedAt).toISOString()).toBe(new Date(S.originalCreatedAt).toISOString())
    expect(new Date(record.observedAt).toISOString()).toBe(new Date(S.webObservedAt).toISOString())
    // 组件片段都标记已确认
    expect(obs.pieces.find((p) => p.id === S.iconPieceId).state).toBe(PIECE_STATE.CONFIRMED)
    expect(obs.pieces.find((p) => p.id === S.webPieceId).state).toBe(PIECE_STATE.CONFIRMED)

    // 同一轮重复确认（模拟连点 / 旧窗再次提交）
    const second = confirmRound(obs, { mergedPieceId: mergedPiece.id })
    expect(second.duplicated).toBe(true)
    expect(second.record).toBe(record)
    expect(obs.confirmed).toHaveLength(1)

    // 用同一 confirmKey 再来一次也不新增
    const third = confirmRound(obs, { confirmKey: record.confirmKey, note: '试图改写' })
    expect(third.duplicated).toBe(true)
    expect(obs.confirmed).toHaveLength(1)
    expect(obs.confirmed[0].note).not.toContain('试图改写')
  })

  it('恢复视图把已确认记录与版本分别呈现', () => {
    const { observation: obs } = freshP12()
    const { mergedPiece } = mergeVersions(obs)
    confirmRound(obs, { mergedPieceId: mergedPiece.id })
    const view = buildRecoveryView(obs)
    expect(view.status).toBe('confirmed')
    expect(view.confirmed).toHaveLength(1)
    expect(view.liveVersions).toHaveLength(0)
    const sync = syncStatus(obs).find((s) => s.pieceId === S.iconPieceId)!
    expect(sync.synced).toBe(true)
  })
})

describe('路径二：先确认雨后记录，补记交值班员续办', () => {
  it('雨后记录按现场时间单独确认，补记仍待处理', () => {
    const { observation: obs } = freshP12()
    const web = obs.pieces.find((p) => p.id === S.webPieceId)!
    const result = confirmRound(obs, { pieceId: web.id })
    expect(result.duplicated).toBe(false)
    expect(obs.confirmed).toHaveLength(1)
    expect(result.record.kind).toBe(PIECE_KIND.RECHECK)
    expect(result.record.note).toContain('2.61m')
    expect(result.record.note).not.toContain('钢丝绳') // 补记事实不混入
    expect(new Date(result.record.observedAt).toISOString()).toBe(new Date(S.webObservedAt).toISOString())

    const icon = obs.pieces.find((p) => p.id === S.iconPieceId)!
    expect(icon.state).toBe(PIECE_STATE.PENDING)
    expect(obs.status).toBe('partially-confirmed')
    const view = buildRecoveryView(obs)
    expect(view.confirmed).toHaveLength(1)
    expect(view.pending.map((p) => p.id)).toContain(S.iconPieceId)
  })

  it('补记移交值班员后进入待续办，离线再进可恢复编辑并单独确认', () => {
    const { observation: obs } = freshP12()
    const web = obs.pieces.find((p) => p.id === S.webPieceId)!
    confirmRound(obs, { pieceId: web.id })

    const handoff = handOffPiece(obs, { pieceId: S.iconPieceId, dutyOfficer: S.dutyOfficer })
    expect(handoff.piece.state).toBe(PIECE_STATE.HANDED_OFF)
    expect(handoff.handoff.dutyOfficer).toBe(S.dutyOfficer)
    expect(obs.handoffs).toHaveLength(1)

    // 离线重开：从持久化信封重建视图，两类内容分别可继续
    const reloaded = JSON.parse(JSON.stringify(obs))
    const view = buildRecoveryView(reloaded)
    expect(view.confirmed).toHaveLength(1)
    expect(view.handoffs[0].status).toBe('待续办')
    expect(view.pending.map((p) => p.id)).toContain(S.iconPieceId)

    // 值班员/巡检员续办：恢复编辑，追加复核内容（原时点作者不变）
    const resumed = resumeHandoff(reloaded, S.iconPieceId)
    expect(resumed.piece.state).toBe(PIECE_STATE.PENDING)
    upsertPiece(reloaded, {
      id: S.iconPieceId,
      observationId: S.observationId,
      pointCode: 'P12',
      kind: PIECE_KIND.SUPPLEMENT,
      note: `${S.iconNote} 值班员复核：已安排停机保养，钢丝绳润滑并更换。`,
      author: S.author,
      source: CHANNELS.ICON,
    })
    expect(reloaded.pieces.find((p) => p.id === S.iconPieceId).createdAt).toBe(
      new Date(S.originalCreatedAt).toISOString(),
    )

    // 补记作为关联材料单独确认 -> 第二条日志，键不同于雨后记录
    const supplementConfirm = confirmRound(reloaded, { pieceId: S.iconPieceId })
    expect(supplementConfirm.duplicated).toBe(false)
    expect(reloaded.confirmed).toHaveLength(2)
    const keys = reloaded.confirmed.map((r) => r.confirmKey)
    expect(new Set(keys).size).toBe(2)
    expect(keys).toContain(`recheck:${S.webPieceId}`)
    expect(keys).toContain(`supplement:${S.iconPieceId}`)
    // 移交单办结并关联确认键
    expect(reloaded.handoffs[0].status).toBe('已办结')
    expect(reloaded.handoffs[0].confirmKey).toBe(`supplement:${S.iconPieceId}`)
    // 两条日志各自只写一次
    expect(confirmRound(reloaded, { pieceId: S.iconPieceId }).duplicated).toBe(true)
    expect(confirmRound(reloaded, { pieceId: web.id }).duplicated).toBe(true)
    expect(reloaded.confirmed).toHaveLength(2)
  })

  it('已确认补记不能再次移交', () => {
    const { observation: obs } = freshP12()
    confirmRound(obs, { pieceId: S.iconPieceId })
    expect(() => handOffPiece(obs, { pieceId: S.iconPieceId })).toThrowError(/已经确认/)
  })
})

describe('覆盖定位与旧草稿迁移', () => {
  it('旧版单草稿与当前状态不符时生成可定位的覆盖事件', () => {
    const { observation: obs, legacyDraft } = freshP12()
    // 清掉夹具自带事件，模拟修复前遗留的旧键
    obs.incidents = []
    const inc = recordLegacyOverwrite(obs, legacyDraft)
    expect(inc?.type).toBe('silent-overwrite')
    expect(inc.lostPieceIds).toEqual(expect.arrayContaining([S.iconPieceId, S.webPieceId]))
    expect(obs.incidents.length).toBe(1)
    // 同一旧草稿重复检测幂等（确定性事件 id）
    recordLegacyOverwrite(obs, legacyDraft)
    expect(obs.incidents.length).toBe(1)
  })

  it('旧草稿内容仍被某个版本代表时不误报覆盖', () => {
    const obs = createObservation({ observationId: 'o', pointCode: 'P12' })
    upsertPiece(obs, { id: 'p1', observationId: 'o', pointCode: 'P12', note: '今天水位正常', source: CHANNELS.LEGACY })
    const inc = recordLegacyOverwrite(obs, { id: 'd1', site: '西闸P12', note: '今天水位正常' })
    expect(inc).toBeNull()
  })

  it('损坏的信封 JSON 安全回退为空信封', () => {
    expect(parseEnvelope('{not json').observations).toEqual({})
    expect(parseEnvelope('').observations).toEqual({})
  })
})

describe('时间与点位显示', () => {
  it('无论运行时区如何，北京时间墙钟值稳定显示', () => {
    // 夹具的雨后现场时间是 2026-12-08 10:20（+08:00）
    expect(formatDateTime(S.webObservedAt)).toBe('2026-12-08 10:20')
    expect(formatDateTime(S.originalCreatedAt)).toBe('2026-12-08 08:10')
    expect(toDateTimeLocalValue(S.webObservedAt)).toBe('2026-12-08T10:20')
  })
})

describe('存储提交合并（控制器 commitEnvelope 路径回归）', () => {
  it('确认与移交等状态流转经信封并集合并后不被磁盘旧副本回退', () => {
    const fixture = createP12Fixture()
    // 模拟控制器：mutate 从磁盘读到 D0，在工作副本上动作，提交时再与磁盘 D0 合并
    const disk = JSON.parse(JSON.stringify(fixture.envelope))
    const work = JSON.parse(JSON.stringify(fixture.envelope))
    const obs = work.observations[S.observationId]

    const web = obs.pieces.find((p) => p.id === S.webPieceId)!
    confirmRound(obs, { pieceId: web.id })
    handOffPiece(obs, { pieceId: S.iconPieceId, dutyOfficer: S.dutyOfficer })

    const merged = mergeEnvelopes(disk, work)
    const m = merged.observations[S.observationId]
    expect(m.confirmed).toHaveLength(1)
    const icon = m.pieces.find((p) => p.id === S.iconPieceId)!
    const webM = m.pieces.find((p) => p.id === S.webPieceId)!
    expect(webM.state).toBe(PIECE_STATE.CONFIRMED)
    expect(icon.state).toBe(PIECE_STATE.HANDED_OFF)
    expect(icon.dutyOfficer).toBe(S.dutyOfficer)
    expect(m.handoffs).toHaveLength(1)
    expect(m.status).toBe('partially-confirmed')

    // 再模拟一次旧标签页用更早的快照提交（同一合并器），新状态仍不丢
    const stale = JSON.parse(JSON.stringify(disk))
    const merged2 = mergeEnvelopes(stale, merged)
    const m2 = merged2.observations[S.observationId]
    expect(m2.pieces.find((p) => p.id === S.iconPieceId).state).toBe(PIECE_STATE.HANDED_OFF)
    expect(m2.confirmed).toHaveLength(1)
  })
})

describe('同步真实性', () => {
  it('只有确认日志覆盖的片段才标记 synced', () => {
    const { observation: obs } = freshP12()
    const statusBefore = syncStatus(obs)
    expect(statusBefore.every((s) => s.synced === false)).toBe(true)
    const web = obs.pieces.find((p) => p.id === S.webPieceId)!
    confirmRound(obs, { pieceId: web.id })
    const statusAfter = Object.fromEntries(syncStatus(obs).map((s) => [s.pieceId, s.synced]))
    expect(statusAfter[S.webPieceId]).toBe(true)
    expect(statusAfter[S.iconPieceId]).toBe(false)
    // 原草稿基准随雨后记录一并作为事实来源进入确认日志，故也为已同步
    expect(statusAfter['piece-p12-original']).toBe(true)
  })
})
