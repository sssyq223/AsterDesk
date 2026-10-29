import type { SessionSummary } from "@asterdesk/shared";

type PermissionMode = SessionSummary["permissionMode"];

/** Controlled draft only; authority is applied by the parent's explicit Save action. */
export function AssistantPermissionSettings({ value, consent, needsConsent, disabled, onChange, onConsentChange }: {
  value: PermissionMode; consent: boolean; needsConsent: boolean; disabled: boolean;
  onChange: (value: PermissionMode) => void; onConsentChange: (value: boolean) => void;
}) {
  return <section className="assistant-permission-fields" aria-label="工具执行权限">
    <label htmlFor="assistant-permission-mode">工具执行权限</label>
    <select id="assistant-permission-mode" value={value} disabled={disabled} onChange={event => onChange(event.target.value as PermissionMode)}>
      <option value="ask">每次询问（默认）</option>
      <option value="accept-edits">允许编辑（命令仍可能需要审批）</option>
      <option value="auto">完全访问（工具免逐次审批）</option>
      <option value="inherit">跟随应用默认权限</option>
    </select>
    <p className="assistant-settings-note">确认派工不等于批准所有命令；角色描述不能授予权限。</p>
    {needsConsent && <label className="assistant-permission-consent"><input type="checkbox" checked={consent} disabled={disabled}
      onChange={event => onConsentChange(event.target.checked)} /><span>我理解：完全访问（含应用默认）可执行本机命令和文件操作，不逐次询问；任务目录不是安全沙箱。</span></label>}
  </section>;
}
