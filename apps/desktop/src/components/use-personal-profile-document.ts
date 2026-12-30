import { useEffect, useRef, useState } from "react";
import { api, type DurableMemory, type PersonalProfileDocument, type PersonalProfileSectionContent, type PersonalProfileVersion, type ProfileSection } from "../lib/api";
import { PROFILE_SECTIONS } from "./personal-profile";

export const PROFILE_CHAPTER_LIMIT = 20_000;
export const PROFILE_DOCUMENT_LIMIT = 80_000;
export const profileCharacterCount = (content: string) => Array.from(content).length;
const exceedsLimits = (sections: PersonalProfileSectionContent[]) => sections.some(item => profileCharacterCount(item.content) > PROFILE_CHAPTER_LIMIT)
  || sections.reduce((total, item) => total + profileCharacterCount(item.content), 0) > PROFILE_DOCUMENT_LIMIT;

function legacySections(memories: DurableMemory[]): PersonalProfileSectionContent[] {
  return PROFILE_SECTIONS.map(section => ({
    section,
    content: memories.filter(memory => (PROFILE_SECTIONS.includes(memory.profileSection ?? "personal") ? memory.profileSection ?? "personal" : "personal") === section).map(memory => memory.content).join("\n\n"),
  }));
}

function initialState(sessionId: string) {
  return {
    sessionId, versions: [] as PersonalProfileVersion[], currentVersionId: null as string | null,
    selectedVersionId: null as string | null, document: null as PersonalProfileDocument | null,
    loading: true, ready: false, loadFailed: false, saving: false, saveFailed: false, saved: false,
    draft: null as PersonalProfileSectionContent[] | null, expectedVersionId: null as string | null,
    editingSection: null as ProfileSection | null, baseline: null as PersonalProfileSectionContent[] | null,
  };
}

/** Own profile reads and optimistic writes independently of generic memory editing. */
export function usePersonalProfileDocument(sessionId: string, refreshKey: number) {
  const [state, setState] = useState(() => initialState(sessionId));
  const latestState = useRef(state);
  latestState.current = state;
  const context = useRef({ sessionId });
  if (context.current.sessionId !== sessionId) context.current = { sessionId };
  const mounted = useRef(false);
  const reads = useRef(0);
  const savingOwner = useRef<object | null>(null);
  const visible = state.sessionId === sessionId ? state : initialState(sessionId);
  const isCurrent = (owner: object) => mounted.current && context.current === owner;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; reads.current++; };
  }, []);

  const loadLatest = async () => {
    const owner = context.current;
    if (latestState.current.sessionId === sessionId && latestState.current.draft) return;
    const request = ++reads.current;
    setState({ ...initialState(sessionId), loading: true });
    try {
      const history = await api.personalProfileHistory(sessionId);
      if (!isCurrent(owner) || request !== reads.current) return;
      if (!history.versions || history.currentVersionId === undefined) throw new Error("Missing profile history");
      const result = await api.personalProfileDocument(sessionId, history.currentVersionId ?? undefined);
      if (!isCurrent(owner) || request !== reads.current) return;
      if (result.document === undefined || (result.document?.id ?? null) !== history.currentVersionId) throw new Error("Inconsistent profile document");
      setState({ ...initialState(sessionId), versions: history.versions, currentVersionId: history.currentVersionId,
        selectedVersionId: history.currentVersionId, document: result.document, loading: false, ready: true });
    } catch {
      if (isCurrent(owner) && request === reads.current) setState(previous => ({ ...previous, loading: false, loadFailed: true }));
    }
  };

  useEffect(() => {
    void loadLatest();
    return () => { reads.current++; };
  }, [sessionId, refreshKey]);

  const selectVersion = async (versionId: string) => {
    if (visible.draft || visible.loading || savingOwner.current === context.current || versionId === visible.selectedVersionId) return;
    const owner = context.current;
    const request = ++reads.current;
    setState(previous => ({ ...previous, selectedVersionId: versionId, document: null, loading: true, ready: false, loadFailed: false, saved: false }));
    try {
      const result = await api.personalProfileDocument(sessionId, versionId);
      if (!isCurrent(owner) || request !== reads.current) return;
      if (!result.document || result.document.id !== versionId) throw new Error("Missing profile version");
      setState(previous => ({ ...previous, document: result.document ?? null, loading: false, ready: true }));
    } catch {
      if (isCurrent(owner) && request === reads.current) setState(previous => ({ ...previous, loading: false, loadFailed: true }));
    }
  };

  const edit = (memories: DurableMemory[], section: ProfileSection = "work_learning") => {
    const current = latestState.current;
    if (current.sessionId !== sessionId || !current.ready || current.loading || current.selectedVersionId !== current.currentVersionId || current.draft) return;
    const sections = current.document?.sections ?? legacySections(memories);
    const draft = PROFILE_SECTIONS.map(name => ({ section: name, content: sections.find(item => item.section === name)?.content ?? "" }));
    const next = { ...current, draft, baseline: draft, editingSection: section,
      expectedVersionId: current.currentVersionId, saveFailed: false, saved: false };
    latestState.current = next;
    setState(next);
  };
  const change = (section: ProfileSection, content: string) => {
    const current = latestState.current;
    if (current.sessionId !== sessionId || savingOwner.current === context.current || !current.draft) return;
    const next = { ...current, draft: current.draft.map(item => item.section === section ? { section, content } : item), saveFailed: false };
    // Keep the latest input available to a blur in the same React event batch.
    latestState.current = next;
    setState(next);
  };
  const cancel = () => {
    const current = latestState.current;
    if (current.sessionId !== sessionId || savingOwner.current === context.current) return;
    const next = { ...current, draft: null, baseline: null, editingSection: null, saveFailed: false };
    latestState.current = next;
    setState(next);
  };
  const tooLong = !!visible.draft && exceedsLimits(visible.draft);
  const save = async () => {
    const current = latestState.current;
    if (!mounted.current || current.sessionId !== sessionId || !current.draft || exceedsLimits(current.draft) || savingOwner.current === context.current) return;
    if (current.baseline?.every((chapter, index) => chapter.content === current.draft?.[index].content)) {
      cancel();
      return;
    }
    const owner = context.current;
    savingOwner.current = owner;
    setState(previous => ({ ...previous, saving: true, saveFailed: false }));
    try {
      const result = await api.personalProfileSave({ action: "profileSave", profileSessionId: sessionId,
        expectedVersionId: current.expectedVersionId, sections: current.draft });
      if (!isCurrent(owner)) return;
      const document = result.document;
      if (!document) throw new Error("Missing saved profile document");
      const next = { ...latestState.current, document, currentVersionId: document.id, selectedVersionId: document.id,
        versions: [document, ...latestState.current.versions.filter(version => version.id !== document.id)],
        draft: null, baseline: null, editingSection: null, saving: false, saved: true };
      latestState.current = next;
      setState(next);
    } catch {
      // Never replace the draft or its expected version after a failed/OCC write.
      if (isCurrent(owner)) setState(previous => ({ ...previous, saving: false, saveFailed: true }));
    } finally {
      if (savingOwner.current === owner) savingOwner.current = null;
    }
  };
  const restoreSelected = async () => {
    const current = latestState.current;
    if (!mounted.current || current.sessionId !== sessionId || !current.document || current.selectedVersionId === current.currentVersionId || savingOwner.current === context.current) return;
    const sections = PROFILE_SECTIONS.map(name => ({
      section: name,
      content: current.document?.sections.find(item => item.section === name)?.content ?? "",
    }));
    if (exceedsLimits(sections)) return;
    const owner = context.current;
    savingOwner.current = owner;
    setState(previous => ({ ...previous, saving: true, saveFailed: false }));
    try {
      const result = await api.personalProfileSave({
        action: "profileSave",
        profileSessionId: sessionId,
        expectedVersionId: current.currentVersionId,
        sections,
      });
      if (!isCurrent(owner)) return;
      const document = result.document;
      if (!document) throw new Error("Missing saved profile document");
      const next = {
        ...latestState.current,
        document,
        currentVersionId: document.id,
        selectedVersionId: document.id,
        versions: [document, ...latestState.current.versions.filter(version => version.id !== document.id)],
        draft: null,
        baseline: null,
        editingSection: null,
        saving: false,
        saved: true,
      };
      latestState.current = next;
      setState(next);
    } catch {
      if (isCurrent(owner)) setState(previous => ({ ...previous, saving: false, saveFailed: true }));
    } finally {
      if (savingOwner.current === owner) savingOwner.current = null;
    }
  };
  return { ...visible, tooLong, edit, change, cancel, save, restoreSelected, selectVersion, reload: loadLatest };
}
