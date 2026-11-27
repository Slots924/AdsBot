import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import CreateCommentAccountsModal from "../components/CreateCommentAccountsModal.jsx";
import SemiautomaticAccountSetupModal from "../components/SemiautomaticAccountSetupModal.jsx";

const profiles = [
    { profileId: "left", profileNo: "10", name: "Довга назва першого профілю" },
    { profileId: "right", profileNo: "20", name: "Другий профіль" },
];
const initialSession = { id: "session", queue: profiles, remaining: { male: 1, female: 1 }, active: null };
const active = {
    profileNo: "10", name: profiles[0].name, nameDraft: "First Last",
    persona: { company: "Test company", profession: "Job", university: "School" },
    statuses: {}, banned: false,
};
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
        geo: "GB", photosDirectory: "test-photos", profiles: profiles.map(({ profileNo, name }) => ({ profileNo, name })),
    }));
});

it("показує поточний профіль, копіює дані й дозволяє завершити після помилки Meta", async () => {
    const running = { ...initialSession, queue: profiles.slice(1), active };
    const failedName = { ...running, active: { ...active, statuses: { changeName: { ok: false, message: "Meta 123 · Ім’я відхилено" } } } };
    const next = { ...running, queue: [], remaining: { male: 0, female: 1 }, active: { ...active, profileNo: "20", nameDraft: "Next Name" } };
    const dispatch = vi.fn().mockResolvedValueOnce(response(running)).mockResolvedValueOnce(response(failedName))
        .mockResolvedValueOnce(response(failedName)).mockResolvedValueOnce(response(next)).mockResolvedValueOnce(response(null));
    window.adsBot = { semiautomaticAccountSetupAction: dispatch };
    const onClose = vi.fn();
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={onClose} />);

    const finalize = screen.getByRole("button", { name: "Створити профіль" });
    const initialSlots = screen.getAllByRole("status").length;
    expect(finalize).toBeDisabled();
    expect(screen.getByTitle(profiles[0].name)).toHaveTextContent(profiles[0].name);
    fireEvent.click(screen.getByRole("button", { name: "Запустити" }));
    await screen.findByText("Працюємо з профілем №10");
    expect(screen.getByRole("button", { name: "Запустити" })).toBeEnabled();
    expect(screen.queryByText("№10", { exact: true })).toBeNull();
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
    expect(dispatch).toHaveBeenCalledWith("copy", { sessionId: "session", profileNo: "10", field: "company" });
    fireEvent.click(finalize);
    await screen.findByDisplayValue("Next Name");
    expect(dispatch).toHaveBeenCalledWith("finalize", { sessionId: "session", profileNo: "10", name: "Updated Name" });
    fireEvent.click(screen.getByRole("button", { name: "Закрити" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

it("дозволяє повторити запуск або вручну замінити профіль після помилки", async () => {
    const failed = { ...initialSession, failedProfileNo: "10" };
    window.adsBot = { semiautomaticAccountSetupAction: vi.fn().mockResolvedValue({
        ok: true, data: { session: failed, error: "Профіль не відкрився" },
    }) };
    render(<SemiautomaticAccountSetupModal initialSession={initialSession} onClose={vi.fn()} />);
    const start = screen.getByRole("button", { name: "Запустити" });
    const replace = screen.getByRole("button", { name: "Замінити" });
    expect(replace).toBeDisabled();
    fireEvent.click(start);
    await screen.findByText("Профіль не відкрився");
    expect(start).toBeEnabled();
    expect(replace).toBeEnabled();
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
