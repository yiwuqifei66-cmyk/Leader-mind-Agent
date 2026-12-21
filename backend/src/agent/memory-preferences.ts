// Only canonical structured outputs may qualify for automatic application.
// Scope and quoted evidence still have to be checked by the memory store.
export function isPresentationPreference(text: string, scope: string) {
  if (text === '项目开工前先列验收场景') return scope === '项目启动'
  return (text === '先讲结论' || text === '先交代背景') && (scope === '通用' || scope === '工作汇报')
}
