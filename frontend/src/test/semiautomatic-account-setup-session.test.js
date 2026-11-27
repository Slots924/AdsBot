// @vitest-environment node
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BAN_TAG_ID, MAN_TAG_ID, WOMAN_TAG_ID } from "../../../config.js";
import { takeNextPhotoSet } from "../../../services/accounts/photoSets.js";
import AdsBotGuiService from "../../../services/gui/AdsBotGuiService.js";
import SemiautomaticAccountSetupSession from "../../../services/gui/SemiautomaticAccountSetupSession.js";

vi.mock("../../../services/profile/tags/markProfileAsBanned.js", () => ({
    default: (adsPower, profile) => adsPower.updateProfileTags(profile.profile_id, [BAN_TAG_ID], "2"),
}));

const directories = [];
afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function pngHeader(width, height) {
    const buffer = Buffer.alloc(24);
    buffer.write("PNG", 1, "ascii");
    buffer.writeUInt32BE(width, 16);
    buffer.writeUInt32BE(height, 20);
    return buffer;
}

async function setup() {
    const directory = await mkdtemp(path.join(tmpdir(), "adsbot-semi-test-"));
    directories.push(directory);
    for (const relativePath of ["Man/Set-A", "Man/Set-B", "Woman/Set-A"]) {
        const folder = path.join(directory, relativePath);
        await mkdir(folder, { recursive: true });
        await Promise.all(["1.png", "2.png", "3.png"].map((file) => writeFile(path.join(folder, file), pngHeader(640, 480))));
    }

    const profiles = ["10", "20", "30"].map((profileNo) => ({ profileNo, name: `Профіль ${profileNo}` }));
    const profileTags = { "10": [BAN_TAG_ID, "other"], "20": [WOMAN_TAG_ID, "other"], "30": [] };
    const page = {
        url: vi.fn(() => "https://www.facebook.com/"), goto: vi.fn(), evaluate: vi.fn(), waitForFunction: vi.fn(),
        isClosed: vi.fn(() => false), bringToFront: vi.fn(),
    };
    const browser = { connected: true, disconnect: vi.fn(async () => {}), newPage: vi.fn(async () => page) };
    const guiService = {
        adsPower: {
            getProfileByNo: vi.fn(async (profileNo) => ({
                profile_no: profileNo, profile_id: profileNo,
                profile_tags: profileTags[profileNo].map((id) => ({ id })),
            })),
            updateProfileTags: vi.fn(async (id, tags, mode) => {
                profileTags[id] = mode === "1" ? tags : [...profileTags[id], ...tags];
            }),
        },
        openAdsPowerProfilePage: vi.fn(async (_number, { onStarted }) => {
            onStarted();
            return { page, browser };
        }),
        navigateAdsPowerProfilePage: AdsBotGuiService.prototype.navigateAdsPowerProfilePage,
        closeAdsPowerProfile: vi.fn(async () => {}),
        updateAdsPowerProfileName: vi.fn(async () => {}),
    };
    const actions = Object.fromEntries(["changeName", "changeAvatar", "changeCover", "deletePosts", "publishPosts"]
        .map((action) => [action, vi.fn(async () => ({ success: true }))]));
    const provider = { getCommentAccountProfiles: vi.fn(async () => ({ profiles: [
        { firstName: "First", lastName: "Man", gender: "male", company: "Company" },
        { firstName: "Second", lastName: "Woman", gender: "female", company: "Other" },
    ] })) };
    const copyText = vi.fn();
    const profileActivityStore = { clearBanned: vi.fn() };
    const manager = new SemiautomaticAccountSetupSession({ guiService, provider, actions, copyText, profileActivityStore });
    const { session } = await manager.execute("prepare", {
        profiles, geo: "GB", maleCount: 1, femaleCount: 1, photosDirectory: directory, profileNameNote: "Примітка",
    });
    const run = (action, profileNo, extra) => manager.execute(action, { sessionId: session.id, profileNo, ...extra });
    return { run, manager, directory, actions, page, browser, guiService, copyText, profileActivityStore };
}

describe("Сесія напівавтоматичного оформлення", () => {
    it("повторно відкриває Facebook у вкладці або запускає той самий закритий профіль", async () => {
        const { run, guiService, page, browser } = await setup();
        await run("start");

        expect((await run("start", "10")).session.active.profileNo).toBe("10");
        expect(page.goto).toHaveBeenCalledWith("https://www.facebook.com/", expect.any(Object));
        expect(browser.newPage).not.toHaveBeenCalled();
        expect(guiService.openAdsPowerProfilePage).toHaveBeenCalledTimes(1);

        page.goto.mockRejectedValueOnce(new Error("Вкладка недоступна"));
        await run("start", "10");
        expect(browser.newPage).toHaveBeenCalledTimes(1);
        page.isClosed.mockReturnValueOnce(true);
        await run("start", "10");
        expect(browser.newPage).toHaveBeenCalledTimes(2);

        browser.connected = false;
        guiService.openAdsPowerProfilePage.mockRejectedValueOnce(new Error("Профіль не відкрився"));
        const failure = await run("start", "10");
        expect(failure.error).toContain("№10");
        expect(failure.session.active.profileNo).toBe("10");
        const retry = await run("start", "10");
        expect(guiService.openAdsPowerProfilePage).toHaveBeenLastCalledWith("10", expect.any(Object));
        expect(retry.session.remaining).toEqual({ male: 1, female: 1 });
        expect(retry.session.queue.map(({ profileNo }) => profileNo)).toEqual(["20", "30"]);
        await run("close");
        expect(browser.disconnect).toHaveBeenCalled();
        expect(guiService.closeAdsPowerProfile).not.toHaveBeenCalled();
    });

    it("дозволяє вручну замінити профіль, який не відкрився вперше", async () => {
        const { run, guiService } = await setup();
        guiService.openAdsPowerProfilePage.mockRejectedValueOnce(new Error("Профіль не відкрився"));
        const failure = await run("start");
        expect(failure.session.failedProfileNo).toBe("10");
        expect(failure.session.queue[0].profileNo).toBe("10");
        const replacement = await run("replace");
        expect(replacement.session.active).toMatchObject({ profileNo: "20", nameDraft: "First Man" });
        expect(replacement.session.remaining.male).toBe(1);
        await run("close");
    });

    it("відпускає сесію після поточної дії, залишаючи браузер відкритим", async () => {
        const { run, guiService, page, browser } = await setup();
        const pending = Promise.withResolvers();
        const launching = Promise.withResolvers();
        guiService.openAdsPowerProfilePage.mockImplementationOnce(() => {
            launching.resolve();
            return pending.promise;
        });
        const starting = run("start");
        await launching.promise;
        const closing = run("close");
        pending.resolve({ page, browser });
        await starting;
        expect((await closing).session).toBeNull();
        expect(browser.disconnect).toHaveBeenCalled();
        expect(guiService.closeAdsPowerProfile).not.toHaveBeenCalled();
    });

    it("переносить дані при заміні та змінює квоту лише після збереження", async () => {
        const { run, directory, actions, guiService, page, copyText, profileActivityStore } = await setup();
        let result = await run("start");
        expect(result.session.remaining).toEqual({ male: 1, female: 1 });
        expect(result.session.queue.map((profile) => profile.profileNo)).toEqual(["20", "30"]);
        expect(result.session.active.banned).toBe(true);
        expect(guiService.openAdsPowerProfilePage).toHaveBeenCalledWith("10", expect.objectContaining({ openUrl: "https://www.facebook.com/" }));
        expect((await run("toggleBan", "10")).session.active.banned).toBe(false);
        expect(guiService.adsPower.updateProfileTags).toHaveBeenLastCalledWith("10", ["other"], "1");
        expect(profileActivityStore.clearBanned).toHaveBeenCalledWith("10");
        expect((await run("toggleBan", "10")).session.active.banned).toBe(true);
        await run("copy", "10", { field: "company" });
        expect(copyText).toHaveBeenCalledWith("Company");
        await run("changeAvatar", "10");
        expect(page.goto).toHaveBeenCalledWith("https://www.facebook.com/me", expect.any(Object));
        expect(actions.changeAvatar).toHaveBeenCalledWith({ page, imagePath: path.join(directory, "Man/Set-A/1.png") });
        const claimed = await takeNextPhotoSet(directory, "male", "99");
        expect(path.basename(claimed.path)).toBe("AdsPower_99");

        result = await run("replace", "10", { name: "Edited Name" });
        expect(result.session.active).toMatchObject({ profileNo: "20", nameDraft: "Edited Name", statuses: {}, persona: { company: "Company" } });
        expect(result.session.remaining.male).toBe(1);
        await run("changeCover", "20");
        expect(actions.changeCover).toHaveBeenCalledWith({ page, imagePath: path.join(directory, "Man/Set-A/2.png") });

        result = await run("finalize", "20", { name: "Edited Name" });
        expect(result.session.remaining).toEqual({ male: 0, female: 1 });
        expect(result.session.active).toMatchObject({ profileNo: "30", nameDraft: "Second Woman" });
        expect(guiService.updateAdsPowerProfileName).toHaveBeenCalledWith("20", "m_Edited Name Примітка");
        expect(guiService.adsPower.updateProfileTags).toHaveBeenCalledWith("20", ["other", MAN_TAG_ID], "1");
        expect(await readdir(path.join(directory, "Man"))).toContain("AdsPower_20");

        result = await run("finalize", "30", { name: "Second Woman" });
        expect(result.session).toMatchObject({ remaining: { male: 0, female: 0 }, active: null });
        expect(guiService.updateAdsPowerProfileName).toHaveBeenLastCalledWith("30", "f_Second Woman Примітка");
        expect(guiService.adsPower.updateProfileTags).toHaveBeenLastCalledWith("30", [WOMAN_TAG_ID], "2");
        expect((await run("close")).session).toBeNull();
    });

    it("завантажує придатні ненумеровані фото і публікує решту", async () => {
        const { run, actions, directory, page } = await setup();
        const folder = path.join(directory, "Man/Set-A");
        await Promise.all(["1.png", "2.png", "3.png"].map((file) => rm(path.join(folder, file))));
        await Promise.all([
            writeFile(path.join(folder, "a-small.png"), pngHeader(100, 100)),
            writeFile(path.join(folder, "b-avatar.png"), pngHeader(300, 300)),
            writeFile(path.join(folder, "c-cover.png"), pngHeader(640, 480)),
            writeFile(path.join(folder, "d-post.png"), pngHeader(640, 480)),
        ]);
        await run("start");

        expect((await run("changeAvatar", "10")).session.active.statuses.changeAvatar.ok).toBe(true);
        expect(actions.changeAvatar).toHaveBeenCalledExactlyOnceWith({ page, imagePath: path.join(folder, "b-avatar.png") });
        expect((await run("changeCover", "10")).session.active.statuses.changeCover.ok).toBe(true);
        expect(actions.changeCover).toHaveBeenCalledExactlyOnceWith({ page, imagePath: path.join(folder, "c-cover.png") });

        await run("publishPosts", "10");
        expect(actions.publishPosts.mock.calls[0][0].posts.map(({ mediaPaths }) => path.basename(mediaPaths[0])))
            .toEqual(["a-small.png", "d-post.png"]);
        await run("close");
    });

    it("переходить до запасного фото, якщо номерне фото замале або API його відхилив", async () => {
        const { run, actions, directory } = await setup();
        const folder = path.join(directory, "Man/Set-A");
        await writeFile(path.join(folder, "1.png"), pngHeader(100, 100));
        await writeFile(path.join(folder, "4.png"), pngHeader(640, 480));
        actions.changeAvatar.mockResolvedValueOnce({ success: false, status: "INVALID_IMAGE" });
        await run("start");
        expect((await run("changeAvatar", "10")).session.active.statuses.changeAvatar.ok).toBe(true);
        expect(actions.changeAvatar.mock.calls.map(([{ imagePath }]) => path.basename(imagePath))).toEqual(["3.png", "4.png"]);
        await run("close");
    });

    it("повторює невдалий крок збереження та залишає наступний профіль у черзі після помилки відкриття", async () => {
        const { run, guiService, manager } = await setup();
        await run("start");
        guiService.adsPower.updateProfileTags.mockRejectedValueOnce(new Error("Помилка збереження тегу"));
        let result = await run("finalize", "10", { name: "First Man" });
        expect(result.error).toBe("Помилка збереження тегу");
        expect(result.session.active.finalizing).toBe(true);
        expect(result.session.remaining.male).toBe(1);

        guiService.openAdsPowerProfilePage.mockImplementationOnce(async (_number, { onStarted }) => {
            onStarted();
            throw new Error("Вкладка не відкрилась");
        });
        result = await run("finalize", "10", { name: "First Man" });
        expect(result.error).toContain("№20");
        expect(result.session.remaining.male).toBe(0);
        expect(result.session.active).toBeNull();
        expect(result.session.queue[0].profileNo).toBe("20");
        expect(guiService.updateAdsPowerProfileName).toHaveBeenCalledTimes(1);
        expect(guiService.closeAdsPowerProfile).toHaveBeenCalledWith("20");
        expect((await run("start")).session.active.profileNo).toBe("20");
        await manager.shutdown();
        expect(guiService.closeAdsPowerProfile).toHaveBeenLastCalledWith("20");
    });

    it("показує помилку Meta й блокує повторну публікацію", async () => {
        const { run, actions, directory, page } = await setup();
        await run("start");
        actions.changeName.mockResolvedValueOnce({ success: false, actionStatus: "GRAPHQL_ERROR", data: {
            mutation: { errors: [{ code: 123, message: "Name rejected; fb_dtsg=hidden" }] },
        } });
        let result = await run("changeName", "10", { name: "New Name" });
        expect(result.session.active.statuses.changeName).toEqual({ ok: false, message: "GRAPHQL_ERROR · 123 · Name rejected; fb_dtsg=[REDACTED]" });
        expect(actions.changeName).toHaveBeenCalledWith({ page, firstName: "New", lastName: "Name" });

        const pending = Promise.withResolvers();
        actions.publishPosts.mockReturnValueOnce(pending.promise);
        const publishing = run("publishPosts", "10");
        await expect(run("publishPosts", "10")).rejects.toThrow("Зачекайте");
        pending.resolve({ success: false, status: "PARTIAL" });
        result = await publishing;
        expect(result.session.active.publishLocked).toBe(true);
        await run("publishPosts", "10");
        expect(actions.publishPosts).toHaveBeenCalledExactlyOnceWith({ page, posts: ["1.png", "2.png", "3.png"].map((file) => ({
            mediaPaths: [path.join(directory, "Man/Set-A", file)], targetDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        })) });
        expect((await run("deletePosts", "10")).session.active.publishLocked).toBe(false);
        await run("close");
    });
});
