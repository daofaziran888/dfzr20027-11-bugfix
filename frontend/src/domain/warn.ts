import type { EntryRow } from '@/data/types'

export const MODULE = 'warn'
export const ENTITY = '预警信息'
export const NAME = '气象预警'
export const OPERATION_TERM = "提交确认"
export const FIELDS = ["预警类型", "预警等级", "发布时间", "影响区域", "预计降水量", "接收时间", "处置措施"]
export const REQUIRED_FIELDS = ["预警类型", "预警等级", "发布时间"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"提交确认": "待确认", "提交预警信息": "已确认", "撤回记录": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  const missing = REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
  // 暴雨预警必须有预计降水量
  if (values["预警类型"]?.includes("暴雨") && !values["预计降水量"]?.trim()) {
    if (!missing.includes("预计降水量")) missing.push("预计降水量（暴雨预警必填）")
  }
  return missing
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

/** 气象预警联动装备准备建议 */
export function equipmentRecommendations(warnEntry: EntryRow): { type: string; suggestion: string; priority: string }[] {
  const type = String(warnEntry["预警类型"] ?? '')
  const level = String(warnEntry["预警等级"] ?? '')
  const recommendations: { type: string; suggestion: string; priority: string }[] = []

  if (type.includes("暴雨") || type.includes("台风")) {
    recommendations.push({ type: "沙袋", suggestion: "检查沙袋完好率，备足破损替换量", priority: "高" })
    recommendations.push({ type: "水泵", suggestion: "确认所有水泵运行正常，试机备勤", priority: "高" })
    recommendations.push({ type: "照明设备", suggestion: "确保应急灯、探照灯满电状态", priority: "中" })
    recommendations.push({ type: "救生衣", suggestion: "检查救生衣存量与有效期", priority: "中" })
    if (level.includes("I级") || level.includes("红色")) {
      recommendations.push({ type: "发电机组", suggestion: "启动发电机，确认油料储备充足", priority: "高" })
      recommendations.push({ type: "帐篷物资", suggestion: "提前装车，做好群众转移安置准备", priority: "高" })
      recommendations.push({ type: "车辆", suggestion: "所有应急车辆加满油待命", priority: "高" })
    }
  }
  if (type.includes("洪水")) {
    recommendations.push({ type: "沙袋", suggestion: "立即向堤防薄弱段运输沙袋", priority: "最高" })
    recommendations.push({ type: "救生衣", suggestion: "全员配发救生衣", priority: "最高" })
  }
  return recommendations
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE, entity: ENTITY, artifact: `${ENTITY}状态记录`,
    count: rows.length, abnormal: rows.filter((row) => row.abnormal).length,
    byType: countByField(rows, "预警类型"),
    byLevel: countByField(rows, "预警等级"),
    byStatus: Object.fromEntries(STATUS_ORDER.map((s) => [s, rows.filter((r) => r.status === s).length])),
  }
}

function countByField(rows: EntryRow[], field: string): Record<string, number> {
  const result: Record<string, number> = {}
  for (const row of rows) {
    const val = String(row[field] || "未知")
    result[val] = (result[val] || 0) + 1
  }
  return result
}