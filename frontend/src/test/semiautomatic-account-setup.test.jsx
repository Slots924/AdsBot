import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import CreateCommentAccountsModal from "../components/CreateCommentAccountsModal.jsx";
import SemiautomaticAccountSetupModal from "../components/SemiautomaticAccountSetupModal.jsx";

const profiles = [
    { profileId: "left", profileNo: "10", name: "Довга назва першого профілю", groupId: "1", groupName: "Початкова група", tags: [] },
    { profileId: "right", profileNo: "20", name: "Другий профіль", groupId: "2", groupName: "Група два", tags: [] },
];
const active = {
    profileNo: "10", name: profiles[0].name, nameDraft: "First Last",
    persona: { company: "Test company", profession: "Job", university: "School" },
    statuses: {}, banned: false, canFinalize: true, photoFolder: "1", photoOptions: ["1", "2", "10"],
};
const initialSession = { id: "session", queue: profiles, remaining: { male: 1, female: 1 }, active, canReplace: true };
const response = (session) => ({ ok: true, data: { session } });
afterEach(cleanup);

it("відкриває інтерактивне вікно з налаштувань напівавтомата", async () => {
    window.adsBot = {
        getCountries: vi.fn().mockResolvedValue({ ok: true, data: [{ code: "GB", name: "United Kingdom" }] }),
        selectAccountPhotosFolder: vi.fn().mockResolvedValue({ ok: true, data: "test-photos" }),
        runCommentAccountSetup: vi.fn(),
        semiautomaticAccountSetupAction: vi.fn().mockResolvedValue(response(initialSession)),
    };
    render(<CreateCommentAccountsModal profiles={profiles} settings={{}} onClose={vi.fn()} onQueued={vi.fn()} onError={vi.fn()} />);
    fireEvent.click(screen.getByRole("radio", { name: "Напівавтомат" }));
    fireEvent.click(screen.getByRole("button", { name: "Цільова країна" }));
    fireEvent.click(await screen.findByRole("button", { name: /GB/ }));
    fireEvent.click(screen.getByRole("button", { name: "Вибрати папку" }));
    await screen.findByDisplayValue("test-photos");
    fireEvent.click(screen.getByRole("button", { name: "Відкрити робоче вікно" }));

    const modal = await screen.findByRole("dialog", { name: "Створення акаунтів під коментарі" });
    expect(within(modal).getByRole("button", { name: "Запустити" })).toBeEnabled();
    expect(window.adsBot.runCommentAccountSetup).not.toHaveBeenCalled();
    expect(window.adsBot.semiautomaticAccountSetupAction).toHaveBeenCalledWith("prepare", expect.objectContaining({
        geo: "GB", photosDirectory: "test-photos", profiles: profiles.map(({ profileId, ...row }) => row),
    }));
});

it("показує поточний профіль, копіює дані й дозволяє завершити після помилки Meta", async () => {
    const running = { ...initialSession, active: { ...active, running: true } };
    const failedName = { ...running, active: { ...running.active, nameDraft: "Updated Name", statuses: { changeName: { ok: false, message: "Meta 123 · Ім’я відхилено" } } } };
    const next = { ...initialSession, queue: [{ ...profiles[0], done: true }, profiles[1]],
        remaining: { male: 0, female: 1 }, active: { ...active, profileNo: "20", nameDraft: "Next Name" } };
    const restored = { ...next, active: { ...failedName.active, done: true, canFinalize: false, photoFolder: "AdsPower_10" } };
    const dispatch = vi.fn().mockResolvedValueOnce(response(running)).mockResolvedValueOnce(response(failedName))
        .mockResolvedValueOnce(response(failedName)).mockResolvedValueOnce(response(next)).mockResolvedValueOnce(response(restored))
        .mockResolvedValueOnce(response(null));
    window.adsBot = { semiautomaticAccountSetupAction: dispatch };
    const onClose = vi.fn();
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={onClose} />);

    const finalize = screen.getByRole("button", { name: "Створити профіль" });
    const initialSlots = screen.getAllByRole("status").length;
    expect(screen.getByRole("button", { name: "Змінити ім’я" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /№10.*Початкова група/ })).toHaveTextContent(profiles[0].name);
    fireEvent.click(screen.getByRole("button", { name: "Запустити" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Змінити ім’я" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Запустити" })).toBeEnabled();
    expect(screen.getByText("№10", { exact: true })).toBeInTheDocument();
    expect(finalize).toBeEnabled();

    fireEvent.change(screen.getByLabelText("Ім’я та прізвище"), { target: { value: "Updated Name" } });
    fireEvent.click(screen.getByRole("button", { name: "Змінити ім’я" }));
    await screen.findByText("Meta 123 · Ім’я відхилено");
    expect(screen.getAllByRole("status")).toHaveLength(initialSlots);
    expect(finalize).toBeEnabled();
    expect(dispatch).toHaveBeenCalledWith("changeName", { sessionId: "session", profileNo: "10", name: "Updated Name" });

    expect(screen.getByLabelText("Компанія")).toHaveValue("Test company");
    fireEvent.click(screen.getByRole("button", { name: "Копіювати: Компанія" }));
    await screen.findByText("Скопійовано");
    expect(dispatch).toHaveBeenCalledWith("copy", { sessionId: "session", profileNo: "10", name: "Updated Name", field: "company" });
    fireEvent.click(finalize);
    await screen.findByDisplayValue("Next Name");
    expect(dispatch).toHaveBeenCalledWith("finalize", { sessionId: "session", profileNo: "10", name: "Updated Name" });
    expect(screen.getByRole("img", { name: "Готово" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /№10.*Початкова група/ }));
    await screen.findByDisplayValue("Updated Name");
    expect(screen.getByText("AdsPower_10")).toBeInTheDocument();
    expect(finalize).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Закрити" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it("дозволяє повторити запуск або вручну замінити профіль після помилки", async () => {
    const failed = { ...initialSession };
    window.adsBot = { semiautomaticAccountSetupAction: vi.fn().mockResolvedValue({
        ok: true, data: { session: failed, error: "Профіль не відкрився" },
    }) };
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={vi.fn()} />);
    const start = screen.getByRole("button", { name: "Запустити" });
    const replace = screen.getByRole("button", { name: "Замінити профіль" });
    fireEvent.click(start);
    await screen.findByText("Профіль не відкрився");
    expect(start).toBeEnabled();
    expect(replace).toBeEnabled();
});

it("показує бан у списку і дає вибрати групу в редакторі профілю", async () => {
    const initialGroups = [{ groupId: "1", groupName: "Початкова група" }, { groupId: "5", groupName: "Нова група" }];
    const banned = { ...initialSession, active: { ...active, banned: true, canFinalize: false },
        queue: [{ ...profiles[0], banned: true }, profiles[1]] };
    const loaded = { ...banned, groups: initialGroups };
    const edited = { ...loaded, queue: [{ ...loaded.queue[0], groupName: "Нова група", groupId: "5", name: "Нова назва" }, profiles[1]] };
    const dispatch = vi.fn().mockResolvedValueOnce(response(banned)).mockResolvedValueOnce(response(loaded))
        .mockResolvedValueOnce(response(edited)).mockResolvedValueOnce(response({ ...initialSession, groups: initialGroups }));
    window.adsBot = { semiautomaticAccountSetupAction: dispatch };
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Бан" }));
    await screen.findByRole("img", { name: "Забанено" });
    fireEvent.click(screen.getByRole("button", { name: "Редагувати профіль №10" }));
    const editor = await screen.findByRole("dialog", { name: "Редагувати профіль №10" });
    const groups = within(editor).getByRole("combobox", { name: "Група AdsPower" });
    await waitFor(() => expect(groups).toBeEnabled());
    fireEvent.focus(groups);
    fireEvent.keyDown(groups, { key: "ArrowDown" });
    fireEvent.keyDown(groups, { key: "ArrowDown" });
    expect(groups).toHaveAttribute("aria-activedescendant", within(editor).getByRole("option", { name: "Нова група" }).id);
    fireEvent.keyDown(groups, { key: "Enter" });
    fireEvent.change(within(editor).getByLabelText("Назва профілю AdsPower"), { target: { value: "Нова назва" } });
    fireEvent.click(within(editor).getByRole("button", { name: "Зберегти" }));
    await waitFor(() => expect(editor).not.toBeInTheDocument());
    expect(dispatch).toHaveBeenCalledWith("editProfile", expect.objectContaining({ targetProfileNo: "10", profileName: "Нова назва", groupId: "5" }));
    expect(screen.getByRole("button", { name: /№10.*Нова група.*Нова назва/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Бан" }));
    await waitFor(() => expect(screen.queryByRole("img", { name: "Забанено" })).not.toBeInTheDocument());
});

it("хрестик закриває вікно одразу під час запуску профілю", () => {
    const dispatch = vi.fn(() => new Promise(() => {}));
    window.adsBot = { semiautomaticAccountSetupAction: dispatch };
    const onClose = vi.fn();
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Запустити" }));
    fireEvent.click(screen.getByRole("button", { name: "Закрити" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenLastCalledWith("close", { sessionId: "session" });
});
