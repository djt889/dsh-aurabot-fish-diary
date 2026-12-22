/**
 * 仅用于离线读取配置片段默认值的假 Schema：API 形状对齐 aurapbot 的 Schema（链式）。
 * 不校验类型；真实宿主校验由 check-sdk.mjs 覆盖。
 */
function field(kind, meta = {}) {
  const node = {
    kind,
    meta,
    default(value) { node.meta.default = value; return node },
    title(value) { node.meta.title = value; return node },
    description(value) { node.meta.description = value; return node },
    hidden(value = true) { node.meta.hidden = value; return node },
    visibleWhen(key) { node.meta.visibleWhen = key; return node },
    max(value) { node.meta.max = value; return node },
    min(value) { node.meta.min = value; return node },
    role(value) { node.meta.role = value; return node },
  }
  return node
}

export function createFakeSchema() {
  return {
    string: () => field('string'),
    boolean: () => field('boolean'),
    number: () => field('number'),
    natural: () => field('number'),
    array: (item) => field('array', { item }),
    dict: (value) => field('dict', { value }),
    const: (value) => field('const', { value }),
    union: (items) => field('union', { items }),
    transform: (inner) => field('transform', { inner }),
    object(fields) {
      const defaults = {}
      for (const [key, def] of Object.entries(fields)) defaults[key] = def?.meta?.default
      const node = { kind: 'object', fields, defaults, meta: {} }
      node.description = (value) => { node.meta.description = value; return node }
      return node
    },
    /** 分节：合并各节 fields/defaults，供离线测试按平铺键读取默认值。 */
    intersect(list) {
      const fields = {}
      const defaults = {}
      for (const part of list) { Object.assign(fields, part.fields); Object.assign(defaults, part.defaults) }
      return { kind: 'intersect', list, fields, defaults, meta: {} }
    },
  }
}
