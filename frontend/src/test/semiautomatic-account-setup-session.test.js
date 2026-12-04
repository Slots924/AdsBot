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
    for (const relativePath of ["Man/1", "Man/2", "Man/10", "Man/15", "Man/Set-A", "Woman/1", "Woman/10"]) {
        const folder = path.join(directory, relativePath);
        await mkdir(folder, { recursive: true });
        const files = relativePath === "Man/15" ? ["1.png", "notes.txt"] : ["1.png", "2.png", "3.png"];
        await Promise.all(files.map((file) => writeFile(path.join(folder, file), pngHeader(640, 480))));
    }

    const profileTags = { "10": ["other"], "20": [WOMAN_TAG_ID, "other"], "30": [BAN_TAG_ID], "40": [], "50": [] };
    const profiles = Object.entries(profileTags).map(([profileNo, tags]) => ({
        profileNo, name: `Профіль ${profileNo}`, groupId: "existing", groupName: "Поточна група",
        tags: tags.map((id) => ({ id })),
    }));
    const storedProfiles = new Map(profiles.map((row) => [row.profileNo, {
        name: row.name, profile_no: row.profileNo, profile_id: row.profileNo, group_id: row.groupId, group_name: row.groupName,
    }]));
    const page = {
        url: vi.fn(() => "https://www.facebook.com/"), goto: vi.fn(), evaluate: vi.fn(), waitForFunction: vi.fn(),
        isClosed: vi.fn(() => false), bringToFront: vi.fn(),
    };
    const browser = { connected: true, disconnect: vi.fn(async () => {}), newPage: vi.fn(async () => page) };
    const guiService = {
        adsPower: {
            getProfileByNo: vi.fn(async (profileNo) => ({
                ...storedProfiles.get(profileNo),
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
        updateAdsPowerProfileName: vi.fn(async (id, name) => { storedProfiles.get(id).name = name; }),
        refreshAdsPowerGroups: vi.fn(async () => [
            { groupId: "existing", groupName: "Поточна група" }, { groupId: "new", groupName: "Нова група" },
        ]),
        moveAdsPowerProfiles: vi.fn(async ([id], groupId) => {
            Object.assign(storedProfiles.get(id), { group_id: groupId, group_name: "Нова група" });
        }),
    };
    const actions = Object.fromEntries(["changeName", "changeAvatar", "changeCover", "deletePosts", "publishPosts"]
        .map((action) => [action, vi.fn(async () => ({ success: true }))]));
    let maleDrafts = 0;
    const provider = {
        getCommentAccountProfiles: vi.fn(async ({ maleCount }) => ({ profiles: [maleCount
            ? { firstName: maleDrafts++ ? "Another" : "First", lastName: "Man", gender: "male", company: "Company" }
            : { firstName: "Second", lastName: "Woman", gender: "female", company: "Other" }] })),
        getAlternativeField: vi.fn(async () => "New company"),
    };
    const copyText = vi.fn();
    const profileActivityStore = { clearBanned: vi.fn(), syncProfileGroups: vi.fn() };
    const manager = new SemiautomaticAccountSetupSession({ guiService, provider, actions, copyText, profileActivityStore });
    const { session } = await manager.execute("prepare", {
        profiles, geo: "GB", maleCount: 1, femaleCount: 1, photosDirectory: directory, profileNameNote: "Примітка",
    });
    const run = (action, profileNo = "10", extra) => manager.execute(action, { sessionId: session.id, profileNo, ...extra });
    return { run, manager, directory, actions, page, browser, guiService, copyText, profileActivityStore, provider };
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
        expect(retry.session.queue.map(({ profileNo }) => profileNo)).toEqual(["10", "20", "30", "40", "50"]);
        await run("close");
        expect(browser.disconnect).toHaveBeenCalled();
        expect(guiService.closeAdsPowerProfile).not.toHaveBeenCalled();
    });

    it("дозволяє вручну замінити профіль, який не відкрився вперше", async () => {
        const { run, guiService } = await setup();
        guiService.openAdsPowerProfilePage.mockRejectedValueOnce(new Error("Профіль не відкрився"));
        const failure = await run("start");
        expect(failure.session.active).toMatchObject({ profileNo: "10", running: false });
        expect(failure.session.queue[0].profileNo).toBe("10");
        const replacement = await run("replace");
        expect(replacement.session.active).toMatchObject({ profileNo: "20", nameDraft: "Another Man", running: false });
        expect(guiService.openAdsPowerProfilePage).toHaveBeenCalledTimes(1);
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

    it("зберігає чернетку пропущеного профілю та просуває незалежні черги після завершення", async () => {
        const { run, directory, actions, guiService, page, copyText, profileActivityStore } = await setup();
        let result = await run("start");
        expect(result.session.remaining).toEqual({ male: 1, female: 1 });
        expect(result.session.active).toMatchObject({ banned: false, photoFolder: "1", photoOptions: ["1", "2", "10"] });
        expect(guiService.openAdsPowerProfilePage).toHaveBeenCalledWith("10", expect.objectContaining({ openUrl: "https://www.facebook.com/" }));
        expect((await run("toggleBan", "10")).session.queue[0].banned).toBe(true);
        expect((await run("toggleBan", "10")).session.active.banned).toBe(false);
        expect(guiService.adsPower.updateProfileTags).toHaveBeenLastCalledWith("10", ["other"], "1");
        expect(profileActivityStore.clearBanned).toHaveBeenCalledWith("10");
        await run("copy", "10", { field: "company" });
        expect(copyText).toHaveBeenCalledWith("Company");
        await run("changeAvatar", "10");
        expect(page.goto).toHaveBeenCalledWith("https://www.facebook.com/me", expect.any(Object));
        expect(actions.changeAvatar).toHaveBeenCalledWith({ page, imagePath: path.join(directory, "Man/1/1.png") });
        expect((await run("choosePhoto", "10", { folder: "15" })).error).toContain("недоступна");
        expect((await run("choosePhoto", "10", { folder: "10" })).session.active.photoFolder).toBe("10");
        const claimed = await takeNextPhotoSet(directory, "male", "99");
        expect(claimed.path).toBe(path.join(directory, "Man/AdsPower_99"));

        result = await run("replace", "10", { name: "Edited Name" });
        expect(result.session.active).toMatchObject({ profileNo: "20", nameDraft: "Another Man", photoFolder: "10", statuses: {} });
        expect(result.session.remaining.male).toBe(1);
        result = await run("select", "20", { targetProfileNo: "10" });
        expect(result.session.active).toMatchObject({ nameDraft: "Edited Name", statuses: { changeAvatar: { ok: true } } });
        await run("select", "10", { targetProfileNo: "20" });
        await run("start", "20");
        await run("changeCover", "20");
        expect(actions.changeCover).toHaveBeenCalledWith({ page, imagePath: path.join(directory, "Man/10/2.png") });

        result = await run("finalize", "20", { name: "Saved Name" });
        expect(result.session.remaining).toEqual({ male: 0, female: 1 });
        expect(result.session.active).toMatchObject({ profileNo: "40", nameDraft: "Second Woman", photoFolder: "1", running: false });
        expect(guiService.updateAdsPowerProfileName).toHaveBeenCalledWith("20", "m_Saved Name Примітка");
        expect(guiService.adsPower.updateProfileTags).toHaveBeenCalledWith("20", ["other", MAN_TAG_ID], "1");
        expect(await readdir(path.join(directory, "Man"))).toContain("AdsPower_20");

        result = await run("select", "40", { targetProfileNo: "10" });
        expect(result.session.active).toMatchObject({ nameDraft: "Edited Name", photoFolder: "2", canFinalize: false });
        await run("select", "10", { targetProfileNo: "40" });
        result = await run("select", "40", { targetProfileNo: "20" });
        expect(result.session.active).toMatchObject({ done: true, nameDraft: "Saved Name", photoFolder: "AdsPower_20" });
        await run("select", "20", { targetProfileNo: "40" });
        result = await run("finalize", "40");
        expect(result.session).toMatchObject({ remaining: { male: 0, female: 0 }, active: { profileNo: "40", done: true } });
        expect(guiService.updateAdsPowerProfileName).toHaveBeenLastCalledWith("40", "f_Second Woman Примітка");
        expect(guiService.adsPower.updateProfileTags).toHaveBeenLastCalledWith("40", [WOMAN_TAG_ID], "2");
        expect(await readdir(path.join(directory, "Woman"))).toContain("AdsPower_40");
        expect((await run("close")).session).toBeNull();
    });

    it("завантажує придатні ненумеровані фото і публікує решту", async () => {
        const { run, actions, directory, page } = await setup();
        const folder = path.join(directory, "Man/1");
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
        const folder = path.join(directory, "Man/1");
        await writeFile(path.join(folder, "1.png"), pngHeader(100, 100));
        await writeFile(path.join(folder, "4.png"), pngHeader(640, 480));
        actions.changeAvatar.mockResolvedValueOnce({ success: false, status: "INVALID_IMAGE" });
        await run("start");
        expect((await run("changeAvatar", "10")).session.active.statuses.changeAvatar.ok).toBe(true);
        expect(actions.changeAvatar.mock.calls.map(([{ imagePath }]) => path.basename(imagePath))).toEqual(["3.png", "4.png"]);
        await run("close");
    });

    it("перегенеровує лише вибране поле поточного профілю", async () => {
        const { run, provider } = await setup();
        const result = await run("regenerate", "10", { field: "company", name: "Edited Name" });
        expect(result.session.active).toMatchObject({ nameDraft: "Edited Name", persona: { company: "New company", gender: "male" } });
        expect(provider.getAlternativeField).toHaveBeenCalledWith("company", expect.objectContaining({ geo: "GB", current: "Company" }));
        const next = await run("replace");
        expect(next.session.active.persona.company).toBe("Company");
        const restored = await run("select", "20", { targetProfileNo: "10" });
        expect(restored.session.active).toMatchObject({ nameDraft: "Edited Name", persona: { company: "New company" } });
        await run("close");
    });

    it("завершує профіль без придатних фото і не повертається на початок списку", async () => {
        const { run, directory, guiService } = await setup();
        const folders = ["1", "2", "10"];
        await Promise.all(folders.map((folder) => rm(path.join(directory, "Man", folder, "2.png"))));
        await Promise.all(folders.map((folder) => rm(path.join(directory, "Man", folder, "3.png"))));
        await run("select", "10", { targetProfileNo: "50" });
        const refreshed = await run("photoOptions", "50");
        expect(refreshed.session.active.photoOptions).toEqual([]);
        const result = await run("finalize", "50");
        expect(result.error).toBeNull();
        expect(result.session).toMatchObject({ canReplace: false, active: { profileNo: "50", done: true } });
        expect(guiService.openAdsPowerProfilePage).not.toHaveBeenCalled();
        expect(await readdir(path.join(directory, "Man"))).not.toContain("AdsPower_50");
        await run("close");
    });

    it("показує часткове збереження назви й повторює лише переміщення групи", async () => {
        const { run, guiService, profileActivityStore } = await setup();
        expect((await run("groups")).session.groups).toContainEqual({ groupId: "new", groupName: "Нова група" });
        const input = { targetProfileNo: "20", profileName: "Ручна назва", groupId: "new" };
        guiService.moveAdsPowerProfiles.mockRejectedValueOnce(new Error("Група недоступна"));
        const failure = await run("editProfile", "10", input);
        expect(failure.error).toContain("Не вдалося зберегти групу");
        expect(failure.session.queue[1]).toMatchObject({ name: "Ручна назва", groupName: "Поточна група" });
        const retry = await run("editProfile", "10", input);
        expect(retry.session.queue[1]).toMatchObject({ name: "Ручна назва", groupName: "Нова група" });
        expect(retry.session.active.profileNo).toBe("10");
        expect(guiService.updateAdsPowerProfileName).toHaveBeenCalledExactlyOnceWith("20", "Ручна назва");
        expect(profileActivityStore.syncProfileGroups).toHaveBeenCalledWith([
            expect.objectContaining({ profile_no: "20", group_id: "new", group_name: "Нова група" }),
        ]);
        await run("close");
    });

    it("повторює невдалий крок збереження й не запускає автоматично наступний профіль", async () => {
        const { run, guiService, manager } = await setup();
        await run("start");
        guiService.adsPower.updateProfileTags.mockRejectedValueOnce(new Error("Помилка збереження тегу"));
        let result = await run("finalize", "10", { name: "First Man" });
        expect(result.error).toBe("Помилка збереження тегу");
        expect(result.session.active.finalizing).toBe(true);
        expect(result.session.remaining.male).toBe(1);

        result = await run("finalize", "10", { name: "First Man" });
        expect(result.error).toBeNull();
        expect(result.session.remaining.male).toBe(0);
        expect(result.session.active).toMatchObject({ profileNo: "20", running: false });
        expect(result.session.queue[0]).toMatchObject({ profileNo: "10", done: true });
        expect(guiService.updateAdsPowerProfileName).toHaveBeenCalledTimes(1);
        expect(guiService.closeAdsPowerProfile).toHaveBeenCalledWith("10");
        expect(guiService.openAdsPowerProfilePage).toHaveBeenCalledTimes(1);
        expect((await run("start", "20")).session.active.profileNo).toBe("20");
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
            mediaPaths: [path.join(directory, "Man/1", file)], targetDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        })) });
        expect((await run("deletePosts", "10")).session.active.publishLocked).toBe(false);
        await run("close");
    });
});
