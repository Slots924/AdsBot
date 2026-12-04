import { useEffect, useId, useRef, useState } from "react";
import { Ban, Check, CircleCheck, CircleX, Copy, LoaderCircle, Pencil, Play, RefreshCw, X } from "lucide-react";

import { UiSelect } from "./shared-ui/index.js";
import { unwrap } from "../lib/api.js";
import "../styles/semiautomatic-account-setup.css";

const actions = [
    ["changeName", "Змінити ім’я"],
    ["changeAvatar", "Змінити аватарку"],
    ["changeCover", "Змінити обкладинку"],
    ["deletePosts", "Видалити всі пости"],
    ["publishPosts", "Зробити пости"],
];
const copyFields = [["company", "Компанія"], ["profession", "Посада"], ["university", "Освіта"]];

function ActionStatus({ pending, status }) {
    return <div className="semi-setup-action-status" role="status" title={status?.message}>
        {pending ? <><LoaderCircle size={16} className="semi-setup-spinner" /> <span>Виконується…</span></>
            : status?.ok ? <><CircleCheck size={16} className="semi-setup-success" /> <span>Виконано</span></>
                : status && <><CircleX size={16} className="semi-setup-error" /> <span>{status.message || "Помилка"}</span></>}
    </div>;
}

function RegenerateButton({ label, disabled, loading, onClick }) {
    const description = `Перегенерувати: ${label}`;
    return <button type="button" className="icon-button" title={description} aria-label={description}
        disabled={disabled} onClick={onClick}>
        {loading ? <LoaderCircle size={15} className="semi-setup-spinner" /> : <RefreshCw size={15} />}
    </button>;
}

export default function SemiautomaticAccountSetupModal({ initialSession, onClose }) {
    const [session, setSession] = useState(initialSession);
    const [name, setName] = useState(initialSession.active?.nameDraft ?? "");
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [copied, setCopied] = useState("");
    const [dialog, setDialog] = useState(null);
    const root = useRef(null);
    const dialogRoot = useRef(null);
    const dialogTrigger = useRef(null);
    const dialogTitle = useId();
    const inFlight = useRef(false);
    const dismissed = useRef(false);
    const copyTimer = useRef(null);
    const { active, queue, remaining } = session;
    const hasQuota = remaining.male + remaining.female > 0;
    const canBrowse = !active?.finalizing && !busy;
    const canEditDraft = canBrowse && Boolean(active?.canFinalize);
    const canRun = canEditDraft && active.running;
    const sideDialogOpen = Boolean(dialog);
    const editing = dialog?.type === "profile";
    const profileToEdit = editing && queue.find((row) => row.profileNo === dialog.profileNo);
    const groupItems = (session.groups ?? []).map(({ groupId, groupName }) => ({ id: groupId, name: groupName || groupId }));
    if (profileToEdit?.groupId && !groupItems.some(({ id }) => id === profileToEdit.groupId)) {
        groupItems.unshift({ id: profileToEdit.groupId, name: profileToEdit.groupName || profileToEdit.groupId });
    }

    useEffect(() => {
        const previousFocus = document.activeElement;
        root.current?.focus();
        return () => {
            clearTimeout(copyTimer.current);
            previousFocus?.focus?.();
        };
    }, []);

    useEffect(() => {
        if (sideDialogOpen) dialogRoot.current?.focus();
    }, [sideDialogOpen]);

    async function run(action, input = {}, pendingAction = action) {
        if (inFlight.current || dismissed.current) return false;
        inFlight.current = true;
        setBusy(pendingAction);
        setError("");
        setCopied("");
        clearTimeout(copyTimer.current);
        try {
            const result = await unwrap(window.adsBot.semiautomaticAccountSetupAction(action, {
                sessionId: session.id, profileNo: active?.profileNo, name, ...input,
            }));
            if (dismissed.current || !result.session) return false;
            setSession(result.session);
            setName(result.session.active?.nameDraft ?? "");
            if (result.error) setError(result.error);
            else if (action === "copy") {
                setCopied(input.field);
                copyTimer.current = setTimeout(() => setCopied(""), 1400);
            }
            return !result.error;
        } catch (failure) {
            if (!dismissed.current) setError(failure.message);
            return false;
        } finally {
            if (!dismissed.current) setBusy("");
            inFlight.current = false;
        }
    }

    function openEditor(event, row) {
        dialogTrigger.current = event.currentTarget;
        setError("");
        setDialog({ type: "profile", profileNo: row.profileNo, profileName: row.name, groupId: row.groupId || "" });
        if (session.groups == null) void run("groups");
    }

    function openPhotoPicker(event) {
        dialogTrigger.current = event.currentTarget;
        setError("");
        setDialog({ type: "photo" });
        void run("photoOptions");
    }

    function closeDialog() {
        setDialog(null);
        setError("");
        requestAnimationFrame(() => dialogTrigger.current?.focus());
    }

    function dismiss() {
        if (dismissed.current) return;
        dismissed.current = true;
        void unwrap(window.adsBot.semiautomaticAccountSetupAction("close", { sessionId: session.id })).catch(() => {});
        onClose();
    }

    function handleKeys(event) {
        const focusRoot = dialog ? dialogRoot.current : root.current;
        if (event.key === "Escape") {
            if (event.target.getAttribute("aria-expanded") === "true") {
                queueMicrotask(() => focusRoot?.focus());
                return;
            }
            event.stopPropagation();
            if (dialog) {
                if (!busy) closeDialog();
            } else dismiss();
        }
        if (event.key !== "Tab") return;
        const controls = [...focusRoot.querySelectorAll("button:not(:disabled), input:not(:disabled)")]
            .filter((control) => !control.closest("[inert]"));
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && [focusRoot, first].includes(document.activeElement)) {
            event.preventDefault();
            last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    }

    const notice = error || (!hasQuota ? "Усі акаунти оформлено"
        : active?.finalizing ? "Повторіть створення, щоб завершити збереження"
            : active?.persona && !remaining[active.persona.gender] && !active.done ? "Квоту для цієї статі вже виконано" : "");

    return <div className="overlay semi-setup-overlay">
        <section className="semi-setup-modal" role="dialog" aria-modal="true" aria-labelledby="semi-setup-title"
            ref={root} tabIndex={-1} onKeyDown={handleKeys}>
            <header className="semi-setup-header" inert={sideDialogOpen}>
                <h2 id="semi-setup-title">Створення акаунтів під коментарі</h2>
                <div className="semi-setup-counts" aria-label="Залишилося створити" aria-live="polite">
                    <span>Чол. <strong>{remaining.male}</strong></span>
                    <span>Жін. <strong>{remaining.female}</strong></span>
                </div>
                <button type="button" className="icon-button" aria-label="Закрити" onClick={dismiss}>
                    <X size={17} />
                </button>
            </header>
            <div className="semi-setup-workspace" inert={sideDialogOpen}>
                <aside className="semi-setup-queue">
                    <h3>Профілі в черзі</h3>
                    <ul>
                        {queue.map((row) => <li key={row.profileNo} className={active?.profileNo === row.profileNo ? "selected" : ""}>
                            <button type="button" className="semi-setup-row-select" disabled={!canBrowse}
                                aria-current={active?.profileNo === row.profileNo ? "true" : undefined}
                                onClick={() => run("select", { targetProfileNo: row.profileNo })}>
                                <span className="semi-setup-row-number">
                                    <strong>№{row.profileNo}</strong>
                                    {row.done && <Check size={15} className="semi-setup-success" role="img" aria-label="Готово" />}
                                    {row.banned && <X size={15} className="semi-setup-error" role="img" aria-label="Забанено" />}
                                </span>
                                <span title={row.groupName || row.groupId || "Групу не вказано"}>{row.groupName || row.groupId || "Групу не вказано"}</span>
                                <span title={row.name || "Без назви"}>{row.name || "Без назви"}</span>
                            </button>
                            <button type="button" className="icon-button" disabled={!canBrowse}
                                title="Редагувати профіль" aria-label={`Редагувати профіль №${row.profileNo}`}
                                onClick={(event) => openEditor(event, row)}><Pencil size={14} /></button>
                        </li>)}
                    </ul>
                </aside>
                <div className="semi-setup-main">
                    <div className="semi-setup-toolbar">
                        <div className="semi-setup-active">
                            <h3>{active ? `Профіль №${active.profileNo}` : "Виберіть профіль"}</h3>
                            <span title={active?.name}>{active?.name || (active ? "Без назви" : "—")}</span>
                        </div>
                        <div className="semi-setup-buttons">
                            <button type="button" className="primary-button" disabled={!canEditDraft}
                                onClick={() => run("start")}>
                                {busy === "start" ? <LoaderCircle size={15} className="semi-setup-spinner" /> : <Play size={15} />} Запустити
                            </button>
                            <button type="button" className="secondary-button" disabled={!canBrowse || !session.canReplace}
                                onClick={() => run("replace")}>
                                {busy === "replace" ? <LoaderCircle size={15} className="semi-setup-spinner" /> : <RefreshCw size={15} />} Замінити профіль
                            </button>
                            <button type="button" className={`secondary-button ${active?.banned ? "semi-setup-banned" : ""}`}
                                aria-pressed={Boolean(active?.banned)} disabled={!active || !canBrowse} onClick={() => run("toggleBan")}>
                                <Ban size={15} /> Бан
                            </button>
                        </div>
                    </div>
                    <div className={`semi-setup-notice ${error ? "semi-setup-error" : ""}`} role="status" title={notice}>{!dialog && notice}</div>
                    <div className="semi-setup-draft">
                        <div className="semi-setup-field-row">
                            <label className="field">
                                <span>Ім’я та прізвище</span>
                                <input value={name} readOnly={!canEditDraft} maxLength={200} onChange={(event) => setName(event.target.value)} />
                            </label>
                            <RegenerateButton label="Ім’я та прізвище" disabled={!canEditDraft} loading={busy === "regenerate:name"}
                                onClick={() => run("regenerate", { field: "name" }, "regenerate:name")} />
                        </div>
                        <div className="semi-setup-photo-row">
                            <span>Папка фото</span>
                            <strong>{active?.photoFolder || (active?.persona ? "Немає придатних наборів" : "—")}</strong>
                            <button type="button" className="secondary-button" disabled={!canEditDraft} onClick={openPhotoPicker}>Змінити папку</button>
                        </div>
                    </div>
                    <div className="semi-setup-operation-grid">
                        <div className="semi-setup-form">
                            {actions.map(([action, label]) => <div className="semi-setup-action" key={action}>
                                <button type="button" className="secondary-button"
                                    disabled={!canRun || (action === "publishPosts" && active.publishLocked)}
                                    onClick={() => run(action)}>{label}</button>
                                <ActionStatus pending={busy === action} status={active?.statuses[action]} />
                            </div>)}
                        </div>
                        <div className="semi-setup-copy-fields">
                            {copyFields.map(([field, label]) => <div className="semi-setup-copy-row" key={field}>
                                <label className="field">
                                    <span>{label}</span>
                                    <input readOnly value={active?.persona?.[field] ?? ""} title={active?.persona?.[field]} />
                                </label>
                                <RegenerateButton label={label} disabled={!canEditDraft} loading={busy === `regenerate:${field}`}
                                    onClick={() => run("regenerate", { field }, `regenerate:${field}`)} />
                                <button type="button" className={`secondary-button ${copied === field ? "semi-setup-copied" : ""}`}
                                    disabled={Boolean(busy) || active?.finalizing || !active?.persona?.[field]} aria-label={`Копіювати: ${label}`}
                                    title={`Копіювати: ${label}`} onClick={() => run("copy", { field })}>
                                    {copied === field ? <Check size={15} /> : <Copy size={15} />}
                                    {copied === field && <span className="semi-setup-sr-only" role="status">Скопійовано</span>}
                                </button>
                            </div>)}
                        </div>
                    </div>
                </div>
            </div>
            <footer className="semi-setup-footer" inert={sideDialogOpen}>
                <button type="button" className="primary-button" disabled={!active?.canFinalize || Boolean(busy)} onClick={() => run("finalize")}>
                    {busy === "finalize" ? <LoaderCircle size={16} className="semi-setup-spinner" /> : <Check size={16} />} Створити профіль
                </button>
            </footer>
            {dialog && <div className="semi-setup-dialog-layer">
                <section className="semi-setup-dialog" role="dialog" aria-modal="true" aria-labelledby={dialogTitle}
                    ref={dialogRoot} tabIndex={-1}>
                    <header>
                        <h3 id={dialogTitle}>{editing ? `Редагувати профіль №${dialog.profileNo}` : "Змінити папку фото"}</h3>
                        <button type="button" className="icon-button" aria-label="Закрити діалог" disabled={Boolean(busy)} onClick={closeDialog}><X size={16} /></button>
                    </header>
                    {editing ? <>
                        <label className="field">
                            <span>Назва профілю AdsPower</span>
                            <input value={dialog.profileName} maxLength={100} disabled={Boolean(busy)}
                                onChange={(event) => setDialog({ ...dialog, profileName: event.target.value })} />
                        </label>
                        <div className="semi-setup-group-field">
                            <span>Група AdsPower</span>
                            <UiSelect items={groupItems} value={dialog.groupId} ariaLabel="Група AdsPower" disabled={Boolean(busy) || !groupItems.length}
                                onChange={(groupId) => setDialog({ ...dialog, groupId })} />
                        </div>
                        <footer>
                            {session.groups == null && busy !== "groups" && <button type="button" className="secondary-button"
                                disabled={Boolean(busy)} onClick={() => run("groups")}>Завантажити групи</button>}
                            <button type="button" className="primary-button" disabled={Boolean(busy) || !dialog.profileName.trim()}
                                onClick={async () => {
                                    if (await run("editProfile", {
                                        targetProfileNo: dialog.profileNo, profileName: dialog.profileName, groupId: dialog.groupId,
                                    })) closeDialog();
                                }}>Зберегти</button>
                        </footer>
                    </> : <UiSelect items={(active?.photoOptions ?? []).map((folder) => ({ id: folder, name: folder }))}
                        value={active?.photoFolder} ariaLabel="Папка фото" disabled={Boolean(busy)}
                        placeholder="Оберіть папку" emptyText="Немає папок із двома фото."
                        onChange={async (folder) => { if (await run("choosePhoto", { folder })) closeDialog(); }} />}
                    {busy && <span role="status" className="semi-setup-dialog-status"><LoaderCircle size={15} className="semi-setup-spinner" /> Зачекайте…</span>}
                    {error && <span className="semi-setup-error" role="alert">{error}</span>}
                </section>
            </div>}
        </section>
    </div>;
}
