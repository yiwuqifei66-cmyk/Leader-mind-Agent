import { useState } from 'react'
import { memoryApi } from './personalApi'
import type { MemorySettings } from './personalApi'
import { WorkspaceStatus } from './PersonalWorkspace'
import { usePersonalResource, usePersonalTask } from './usePersonalResource'

export function MemorySettingsPanel({ onStartTemporary }: { onStartTemporary: () => void }) {
  const settings = usePersonalResource(memoryApi.settings)
  const task = usePersonalTask()
  const [saved, setSaved] = useState<MemorySettings>()
  const value = saved ?? settings.data

  function update(key: keyof MemorySettings, enabled: boolean) {
    void task.run(async () => setSaved(await memoryApi.updateSettings({ [key]: enabled })))
  }

  return (
    <fieldset className="mt-3 min-w-0 rounded-lg border border-solid border-[var(--line)] px-3 pb-3">
      <legend className="px-1 text-sm font-semibold">个人记忆</legend>
      <WorkspaceStatus error={settings.error} notice={settings.loading ? '正在加载个人记忆设置…' : undefined} onRetry={settings.reload} />
      <WorkspaceStatus error={task.error} />
      {value && (
        <>
          <label className="personal-memory">
            <span><strong>使用个人记忆</strong><span>在相关对话中读取已生效的个人偏好和背景。</span></span>
            <input className="personal-switch" type="checkbox" role="switch" aria-label="使用个人记忆" checked={value.enabled}
              disabled={task.pending} onChange={(event) => update('enabled', event.target.checked)} />
          </label>
          <label className="personal-memory">
            <span><strong>从站内对话自动提炼</strong><span>在新对话启动时处理符合条件的过往会话。</span></span>
            <input className="personal-switch" type="checkbox" role="switch" aria-label="从站内对话自动提炼" checked={value.autoExtract}
              disabled={task.pending} onChange={(event) => update('autoExtract', event.target.checked)} />
          </label>
        </>
      )}
      <p>临时对话不读写个人记忆。消息和附件会保留在历史记录中，可手动删除。已提交的反馈单独保存。</p>
      <button type="button" className="button-secondary personal-action" disabled={!value} onClick={onStartTemporary}>开始临时对话</button>
    </fieldset>
  )
}
