import { useEffect, useRef, useState } from "react";
import { Ban, Check, CircleCheck, CircleX, Copy, LoaderCircle, Play, RefreshCw, X } from "lucide-react";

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

export default function SemiautomaticAccountSetupModal({ initialSession, onClose }) {
    const [session, setSession] = useState(initialSession);
    const [name, setName] = useState(initialSession.active?.nameDraft ?? "");
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");
    const [copied, setCopied] = useState("");
    const root = useRef(null);
    const inFlight = useRef(false);
    const dismissed = useRef(false);
    const copyTimer = useRef(null);
    const { active, queue, remaining } = session;
    const hasQuota = remaining.male + remaining.female > 0;
    const canAct = active && !active.finalizing && !busy;
    const canStart = !busy && (active || (hasQuota && queue.length));
    const canReplace = (canAct && queue.length) || (!busy && !active && session.failedProfileNo && queue.length > 1);

    useEffect(() => {
        const previousFocus = document.activeElement;
        root.current?.focus();
        return () => {
            clearTimeout(copyTimer.current);
            previousFocus?.focus?.();
        };
    }, []);

    async function run(action, input = {}) {
        if (inFlight.current || dismissed.current) return;
        inFlight.current = true;
        setBusy(action);
        setError("");
        setCopied("");
        clearTimeout(copyTimer.current);
        try {
            const result = await unwrap(window.adsBot.semiautomaticAccountSetupAction(action, {
                sessionId: session.id, profileNo: active?.profileNo, ...input,
            }));
            if (dismissed.current || !result.session) return;
            setSession(result.session);
            if (result.session.active?.profileNo !== active?.profileNo) {
                setName(result.session.active?.nameDraft ?? "");
            }
            if (result.error) setError(result.error);
            else if (action === "copy") {
                setCopied(input.field);
                copyTimer.current = setTimeout(() => setCopied(""), 1400);
            }
        } catch (failure) {
            if (!dismissed.current) setError(failure.message);
        } finally {
            if (!dismissed.current) setBusy("");
            inFlight.current = false;
        }
    }

    function dismiss() {
        if (dismissed.current) return;
        dismissed.current = true;
        void unwrap(window.adsBot.semiautomaticAccountSetupAction("close", { sessionId: session.id })).catch(() => {});
        onClose();
    }

    function handleKeys(event) {
        if (event.key === "Escape") {
            event.stopPropagation();
            dismiss();
        }
        if (event.key !== "Tab") return;
        const controls = [...root.current.querySelectorAll("button:not(:disabled), input:not(:disabled)")];
        const first = controls[0];
        const last = controls.at(-1);
        if (event.shiftKey && [root.current, first].includes(document.activeElement)) {
            event.preventDefault();
            last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    }

    const notice = error || (!hasQuota ? "Усі акаунти оформлено" : !active && !queue.length ? "У черзі немає профілів" : "");

    return <div className="overlay semi-setup-overlay">
        <section className="semi-setup-modal" role="dialog" aria-modal="true" aria-labelledby="semi-setup-title"
            ref={root} tabIndex={-1} onKeyDown={handleKeys}>
            <header className="semi-setup-header">
                <h2 id="semi-setup-title">Створення акаунтів під коментарі</h2>
                <div className="semi-setup-counts" aria-label="Залишилося створити" aria-live="polite">
                    <span>Чол. <strong>{remaining.male}</strong></span>
                    <span>Жін. <strong>{remaining.female}</strong></span>
                </div>
                <button type="button" className="icon-button" aria-label="Закрити" onClick={dismiss}>
                    <X size={17} />
                </button>
            </header>
            <div className="semi-setup-workspace">
                <aside className="semi-setup-queue">
                    <h3>Профілі в черзі</h3>
                    <ul>
                        {queue.map(({ profileNo, name: profileName }) => <li key={profileNo}>
                            <strong>№{profileNo}</strong>
                            <span title={profileName || "Без назви"}>{profileName || "Без назви"}</span>
                        </li>)}
                    </ul>
                </aside>
                <div className="semi-setup-main">
                    <div className="semi-setup-toolbar">
                        <div className="semi-setup-active">
                            <h3>{active ? `Працюємо з профілем №${active.profileNo}` : "Активний профіль"}</h3>
                            <span title={active?.name}>{active?.name || (active ? "Без назви" : "—")}</span>
                        </div>
                        <div className="semi-setup-buttons">
                            <button type="button" className="primary-button" disabled={!canStart}
                                onClick={() => run("start")}>
                                {busy === "start" ? <LoaderCircle size={15} className="semi-setup-spinner" /> : <Play size={15} />} Запустити
                            </button>
                            <button type="button" className="secondary-button" disabled={!canReplace}
                                onClick={() => run("replace", { name })}>
                                {busy === "replace" ? <LoaderCircle size={15} className="semi-setup-spinner" /> : <RefreshCw size={15} />} Замінити
                            </button>
                            <button type="button" className={`secondary-button ${active?.banned ? "semi-setup-banned" : ""}`}
                                aria-pressed={Boolean(active?.banned)} disabled={!canAct} onClick={() => run("toggleBan")}>
                                <Ban size={15} /> Бан
                            </button>
                        </div>
                    </div>
                    <div className={`semi-setup-notice ${error ? "semi-setup-error" : ""}`} role="status" title={notice}>{notice}</div>
                    <div className="semi-setup-form">
                        {actions.map(([action, label]) => <div className="semi-setup-action" key={action}>
                            {action === "changeName" ? <label className="field">
                                <span>Ім’я та прізвище</span>
                                <input value={name} disabled={!canAct} maxLength={200} onChange={(event) => setName(event.target.value)} />
                            </label> : null}
                            <button type="button" className="secondary-button"
                                disabled={!canAct || (action === "publishPosts" && active.publishLocked)}
                                onClick={() => run(action, action === "changeName" ? { name } : {})}>{label}</button>
                            <ActionStatus pending={busy === action} status={active?.statuses[action]} />
                        </div>)}
                    </div>
                    <div className="semi-setup-copy-fields">
                        {copyFields.map(([field, label]) => <div className="semi-setup-copy-row" key={field}>
                            <label className="field">
                                <span>{label}</span>
                                <input readOnly value={active?.persona[field] ?? ""} title={active?.persona[field]} />
                            </label>
                            <button type="button" className={`secondary-button ${copied === field ? "semi-setup-copied" : ""}`}
                                disabled={!canAct || !active.persona[field]} aria-label={`Копіювати: ${label}`}
                                onClick={() => run("copy", { field })}>
                                {copied === field ? <Check size={15} /> : <Copy size={15} />}
                                <span>{copied === field ? "Скопійовано" : "Копіювати"}</span>
                            </button>
                        </div>)}
                    </div>
                </div>
            </div>
            <footer className="semi-setup-footer">
                <button type="button" className="primary-button" disabled={!active || Boolean(busy)} onClick={() => run("finalize", { name })}>
                    {busy === "finalize" ? <LoaderCircle size={16} className="semi-setup-spinner" /> : <Check size={16} />} Створити профіль
                </button>
            </footer>
        </section>
    </div>;
}
