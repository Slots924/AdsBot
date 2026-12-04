import { useEffect, useRef, useState } from "react";
import { FolderOpen, LoaderCircle, X } from "lucide-react";

import GeoSelect from "./GeoSelect.jsx";
import AccountCreationType from "./AccountCreationType.jsx";
import SemiautomaticAccountSetupModal from "./SemiautomaticAccountSetupModal.jsx";
import { errorDetails, unwrap } from "../lib/api.js";


export default function CreateCommentAccountsModal({
    profiles,
    semiautomaticProfiles = profiles,
    settings,
    lastPhotosDirectory = "",
    onPhotosDirectoryChange = () => {},
    onClose,
    onQueued,
    onSemiautomaticClose = onClose,
    onError,
}) {
    const [countries, setCountries] = useState([]);
    const [draft, setDraft] = useState({
        geo: "",
        namesGeo: "",
        companiesGeo: "",
        universitiesGeo: "",
        professionsGeo: "",
        maleCount: String(profiles.length),
        femaleCount: "0",
        photosDirectory: "",
        profileNameNote: "",
        creationType: "ui",
        actionDelaySeconds: "30",
        checkGender: true,
        operations: {
            changeName: true,
            changeAvatar: true,
            changeCover: true,
            deletePosts: true,
            publishPosts: true,
            fillAbout: true,
            deleteBio: true,
        },
    });
    const [saving, setSaving] = useState(false);
    const [session, setSession] = useState(null);
    const submitting = useRef(false);
    const geo = String(draft.geo ?? "").trim().toUpperCase();
    const maleCount = Number(draft.maleCount);
    const femaleCount = Number(draft.femaleCount);
    const isAutoupload = draft.creationType === "autoupload";
    const isSemiautomatic = draft.creationType === "semiautomatic";
    const quotaExceedsSelection = isSemiautomatic && maleCount + femaleCount > profiles.length;
    const needsPhotos = isSemiautomatic || draft.operations.changeAvatar
        || draft.operations.changeCover
        || draft.operations.publishPosts;
    const canSubmit = /^[A-Z]{2}$/.test(geo)
        && Number.isInteger(maleCount)
        && Number.isInteger(femaleCount)
        && maleCount >= 0
        && femaleCount >= 0
        && maleCount + femaleCount > 0
        && !quotaExceedsSelection
        && (!needsPhotos || draft.photosDirectory)
        && (!isAutoupload || (draft.actionDelaySeconds !== "" && Number.isFinite(Number(draft.actionDelaySeconds))
            && Number(draft.actionDelaySeconds) >= 0 && Number(draft.actionDelaySeconds) <= 86400));

    const setOperation = (operation, enabled) => {
        setDraft((current) => ({
            ...current,
            operations: {
                ...current.operations,
                [operation]: enabled,
            },
        }));
    };

    useEffect(() => {
        unwrap(window.adsBot.getCountries()).then(setCountries).catch(() => {});
    }, []);

    const chooseFolder = async () => {
        try {
            const selected = await unwrap(
                window.adsBot.selectAccountPhotosFolder(lastPhotosDirectory)
            );
            if (selected) {
                setDraft((current) => ({
                    ...current,
                    photosDirectory: selected,
                }));
                onPhotosDirectoryChange(selected);
            }
        } catch (error) {
            onError(errorDetails(error));
        }
    };

    const submit = async (event) => {
        event.preventDefault();
        if (!canSubmit || submitting.current) return;
        submitting.current = true;
        setSaving(true);
        try {
            const setup = {
                geo,
                namesGeo: draft.namesGeo || geo,
                companiesGeo: draft.companiesGeo || geo,
                universitiesGeo: draft.universitiesGeo || geo,
                professionsGeo: draft.professionsGeo || geo,
                maleCount,
                femaleCount,
                photosDirectory: draft.photosDirectory,
                profileNameNote: draft.profileNameNote.trim(),
            };
            if (isSemiautomatic) {
                const result = await unwrap(window.adsBot.semiautomaticAccountSetupAction("prepare", {
                    ...setup, profiles: semiautomaticProfiles.map(({ profileNo, name, groupId, groupName, tags }) =>
                        ({ profileNo, name, groupId, groupName, tags })),
                }));
                setSession(result.session);
                return;
            }
            onQueued(await unwrap(window.adsBot.runCommentAccountSetup({
                ...setup,
                profileNos: profiles.map((item) => item.profileNo),
                creationType: draft.creationType,
                actionDelaySeconds: Number(draft.actionDelaySeconds),
                checkGender: draft.checkGender,
                operations: { ...draft.operations },
                browserMode: settings.accountSetupBrowserMode,
                commentWorkerConcurrency: settings.accountSetupWorkerConcurrency,
                commentWorkerProxyIds: settings.accountSetupWorkerProxyIds,
            })));
        } catch (error) {
            onError(errorDetails(error));
        } finally {
            submitting.current = false;
            setSaving(false);
        }
    };

    if (session) return <SemiautomaticAccountSetupModal initialSession={session} onClose={onSemiautomaticClose} />;

    return (
        <div className="overlay">
            <form className="modal action-modal account-setup-modal" onSubmit={submit}>
                <button type="button" className="modal-close" disabled={saving} onClick={onClose}>
                    <X size={17} />
                </button>
                <span className="eyebrow">AdsPower setup</span>
                <h2>Створити акаунти під коментарі</h2>
                <p className="account-setup-selected">
                    Вибрано профілів: {profiles.length}
                </p>
                <div className="account-setup-list">
                    {profiles.map((profile) => (
                        <span key={profile.profileId}>
                            {profile.profileNo} · {profile.name || "Без назви"}
                        </span>
                    ))}
                </div>
                <fieldset className="account-creation-choice">
                    <legend>Тип створення</legend>
                    <div className="account-creation-options">
                        {["ui", "api", "autoupload", "semiautomatic"].map(type => <label key={type}
                            className={`account-creation-option account-creation-option-${type} ${draft.creationType === type ? "selected" : ""}`}>
                            <input type="radio" name="creationType" value={type} checked={draft.creationType === type}
                                onChange={() => setDraft(current => ({ ...current, creationType: type }))} />
                            <AccountCreationType type={type} />
                        </label>)}
                    </div>
                </fieldset>
                {isAutoupload && <label className="field account-creation-delay">
                    <span id="account-creation-delay-label">Вкажіть затримку між запитами</span>
                    <div className="account-creation-delay-input"><input aria-labelledby="account-creation-delay-label" type="number" min="0" max="86400" step="1" required
                        value={draft.actionDelaySeconds} onChange={event => setDraft(current => ({ ...current, actionDelaySeconds: event.target.value }))} /><span>с</span></div>
                </label>}
                <div className="creative-fields-row">
                    <label className="field geo-field">
                        <span>Цільова країна</span>
                        <GeoSelect
                            layout="list"
                            countries={countries}
                            value={draft.geo}
                            placeholder="Оберіть країну"
                            ariaLabel="Цільова країна"
                            onChange={(nextGeo) => setDraft((current) => ({
                                ...current,
                                geo: nextGeo,
                            }))}
                        />
                    </label>
                    <label className="field">
                        <span>Чоловічих</span>
                        <input
                            type="number"
                            min="0"
                            value={draft.maleCount}
                            onChange={(event) => setDraft((current) => ({
                                ...current,
                                maleCount: event.target.value,
                            }))}
                        />
                    </label>
                    <label className="field">
                        <span>Жіночих</span>
                        <input
                            type="number"
                            min="0"
                            value={draft.femaleCount}
                            onChange={(event) => setDraft((current) => ({
                                ...current,
                                femaleCount: event.target.value,
                            }))}
                        />
                    </label>
                </div>
                {quotaExceedsSelection && <small className="settings-hint">Кількість акаунтів перевищує кількість вибраних профілів.</small>}
                <details className="account-setup-advanced">
                    <summary>Розширені налаштування</summary>
                    {!isSemiautomatic && <section className="account-setup-operations">
                        <strong>Дії над Facebook-профілем</strong>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.checkGender} onChange={(event) => setDraft((current) => ({ ...current, checkGender: event.target.checked }))} /><span>Перевіряти стать</span></label>
                        <small className="settings-hint">Увімкнено — пропускати акаунти з тегом Man або Woman. Вимкнено — доробляти їх зі збереженням статі; вкажіть відповідну кількість чоловічих і жіночих акаунтів.</small>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.changeName} onChange={(event) => setOperation("changeName", event.target.checked)} /><span>Змінити ім’я Facebook</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.changeAvatar} onChange={(event) => setOperation("changeAvatar", event.target.checked)} /><span>Змінити аватарку</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.changeCover} onChange={(event) => setOperation("changeCover", event.target.checked)} /><span>Змінити обкладинку</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.deletePosts} onChange={(event) => setOperation("deletePosts", event.target.checked)} /><span>Видалити старі пости</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.publishPosts} onChange={(event) => setOperation("publishPosts", event.target.checked)} /><span>Опублікувати фото-пости</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.fillAbout} onChange={(event) => setOperation("fillAbout", event.target.checked)} /><span>Заповнити інформацію About</span></label>
                        <label className="checkbox-line compact"><input type="checkbox" checked={draft.operations.deleteBio} disabled={!draft.operations.fillAbout} onChange={(event) => setOperation("deleteBio", event.target.checked)} /><span>Видалити bio</span></label>
                    </section>}
                    <p className="settings-hint">Якщо поле країни не вибране, використовується цільова країна.</p>
                    <div className="form-grid">
                        <label className="field">
                            <span>Імена</span>
                            <GeoSelect disabled={!isSemiautomatic && !draft.operations.changeName} layout="list" countries={countries} value={draft.namesGeo} placeholder={geo || "Як цільова країна"} ariaLabel="Країна для імен" onChange={(value) => setDraft((current) => ({ ...current, namesGeo: value }))} />
                        </label>
                        <label className="field">
                            <span>Компанії</span>
                            <GeoSelect disabled={!isSemiautomatic && !draft.operations.fillAbout} layout="list" countries={countries} value={draft.companiesGeo} placeholder={geo || "Як цільова країна"} ariaLabel="Країна для компаній" onChange={(value) => setDraft((current) => ({ ...current, companiesGeo: value }))} />
                        </label>
                        <label className="field">
                            <span>Професії</span>
                            <GeoSelect disabled={!isSemiautomatic && !draft.operations.fillAbout} layout="list" countries={countries} value={draft.professionsGeo} placeholder={geo || "Як цільова країна"} ariaLabel="Країна для професій" onChange={(value) => setDraft((current) => ({ ...current, professionsGeo: value }))} />
                        </label>
                        <label className="field">
                            <span>Навчання</span>
                            <GeoSelect disabled={!isSemiautomatic && !draft.operations.fillAbout} layout="list" countries={countries} value={draft.universitiesGeo} placeholder={geo || "Як цільова країна"} ariaLabel="Країна для навчання" onChange={(value) => setDraft((current) => ({ ...current, universitiesGeo: value }))} />
                        </label>
                    </div>
                </details>
                <label className="field">
                    <span>Папка з фото{needsPhotos ? "" : " (не потрібна)"}</span>
                    <div className="inline-field">
                        <input
                            readOnly
                            value={draft.photosDirectory}
                            placeholder={needsPhotos ? "Оберіть папку…" : "Фото-дії вимкнені"}
                        />
                        <button
                            type="button"
                            className="secondary-button"
                            disabled={!needsPhotos}
                            onClick={chooseFolder}
                        >
                            <FolderOpen size={15} /> Вибрати папку
                        </button>
                    </div>
                </label>
                <small className="settings-hint account-setup-hint">
                    У папці мають бути каталоги Man і Woman. Всередині — окрема
                    папка на набір фото. Файл 1 — аватар, 2 — обкладинка
                    (JPG, JPEG, PNG, WEBP). Решта фото йдуть у пости. Після
                    успіху папка стає AdsPower_номер.
                </small>
                <label className="field">
                    <span id="account-setup-note-label">Помітка до імені AdsPower (необов’язково)</span>
                    <input
                        aria-labelledby="account-setup-note-label"
                        aria-describedby="account-setup-note-hint"
                        value={draft.profileNameNote}
                        placeholder="Коротка помітка, 1–2 слова"
                        onChange={(event) => setDraft((current) => ({
                            ...current,
                            profileNameNote: event.target.value,
                        }))}
                    />
                    <small id="account-setup-note-hint" className="settings-hint">
                        Додається в кінці імені після успішного створення акаунта та перейменування AdsPower-профілю.
                    </small>
                </label>
                <div className="form-actions">
                    <button type="button" className="secondary-button" disabled={saving} onClick={onClose}>
                        Скасувати
                    </button>
                    <button className="primary-button" disabled={!canSubmit || saving}>
                        {saving && <LoaderCircle size={15} className="semi-setup-spinner" />}
                        {isSemiautomatic ? "Відкрити робоче вікно" : "У чергу"}
                    </button>
                </div>
            </form>
        </div>
    );
}
