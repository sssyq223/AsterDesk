import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { GroupChatRole } from "@asterdesk/shared";
import { Button } from "./ui";
import "./group-chat.css";

type RoleDraft = Pick<GroupChatRole, "roleId" | "displayName" | "instructions">;

const initialRoles: RoleDraft[] = [
  { roleId: "analyst", displayName: "Analyst", instructions: "" },
  { roleId: "writer", displayName: "Writer", instructions: "" },
];

export function NewGroupChatDialog({
  onClose,
  onCreate,
  onError,
}: {
  onClose: () => void;
  onCreate: (roles: GroupChatRole[]) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const { t } = useTranslation();
  const [roles, setRoles] = useState<RoleDraft[]>(initialRoles);
  const [saving, setSaving] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const savingRef = useRef(false);
  const label = (key: string, value: string) => t(key, { defaultValue: value });

  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const firstInput = dialogRef.current?.querySelector<HTMLInputElement>("input");
    firstInput?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !savingRef.current) onClose();
      if (event.key !== "Tab") return;
      const controls = dialogRef.current?.querySelectorAll<HTMLElement>(
        'input:not([disabled]), textarea:not([disabled]), button:not([disabled])',
      );
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [onClose]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRef.current || roles.length < 2 || roles.length > 3) return;
    const configured = roles.map((role, index) => {
      const slug = role.displayName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      return {
        ...role,
        roleId: `${slug || "role"}-${index + 1}`,
        displayName: role.displayName.trim(),
        instructions: role.instructions.trim(),
      };
    });
    if (configured.some((role) => !role.roleId || !role.displayName || !role.instructions)) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onCreate(configured);
      onClose();
    } catch (error) {
      onError(error);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const dialog = (
    <div className="overlay" role="presentation" onClick={(event) => {
      if (event.target === event.currentTarget && !savingRef.current) onClose();
    }}>
      <div ref={dialogRef} className="dialog group-chat-dialog" role="dialog" aria-modal="true" aria-labelledby="new-group-chat-title" onClick={(event) => event.stopPropagation()}>
        <h2 id="new-group-chat-title">{label("groupChat.createTitle", "New group chat")}</h2>
        <p>{label("groupChat.createDescription", "Add at least two roles. Each role needs a name and instructions.")}</p>
        <form onSubmit={(event) => void submit(event)}>
          {roles.map((role, index) => (
            <fieldset key={index}>
              <legend>{label("groupChat.role", "Role")} {index + 1}</legend>
              <label>
                {label("groupChat.roleName", "Name")}
                <input required maxLength={60} value={role.displayName} disabled={saving} onChange={(event) => setRoles((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, displayName: event.target.value, roleId: event.target.value } : item))} />
              </label>
              <label>
                {label("groupChat.roleInstructions", "Instructions")}
                <textarea required rows={3} value={role.instructions} disabled={saving} onChange={(event) => setRoles((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, instructions: event.target.value } : item))} />
              </label>
              {roles.length > 2 ? <Button type="button" variant="ghost" disabled={saving} onClick={() => setRoles((current) => current.filter((_, itemIndex) => itemIndex !== index))}>{label("groupChat.removeRole", "Remove role")}</Button> : null}
            </fieldset>
          ))}
          <Button type="button" variant="ghost" disabled={saving || roles.length >= 3} onClick={() => setRoles((current) => [...current, { roleId: `role-${current.length + 1}`, displayName: "", instructions: "" }])}>{label("groupChat.addRole", "Add role")}</Button>
          <div className="session-rename-dialog-actions">
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>{label("common.cancel", "Cancel")}</Button>
            <Button type="submit" variant="primary" disabled={saving || roles.some((role) => !role.displayName.trim() || !role.instructions.trim())}>{saving ? label("groupChat.creating", "Creating…") : label("groupChat.create", "Create group")}</Button>
          </div>
        </form>
      </div>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
