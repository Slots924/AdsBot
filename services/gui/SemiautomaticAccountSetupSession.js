import { randomUUID } from "node:crypto";

import { BAN_TAG_ID, MAN_TAG_ID, WOMAN_TAG_ID } from "../../config.js";
import changeFacebookName from "../../facebook/api-workflows/accounts/changeFacebookName.js";
import changeProfilePicture from "../../facebook/api-actions/profile/changeProfilePicture.js";
import changeCoverPhoto from "../../facebook/api-actions/profile/changeCoverPhoto.js";
import clearProfilePosts from "../../facebook/api-workflows/profile/clearProfilePosts.js";
import publishProfilePostsWithDates from "../../facebook/api-workflows/profile/publishProfilePostsWithDates.js";
import { ensureFacebookPage } from "../../facebook/api/runtime.js";
import buildAdsPowerProfileName from "../accounts/buildAdsPowerProfileName.js";
import { classifyPhotoFiles, listPhotoSetFiles, renamePhotoSet, reserveNextPhotoSet } from "../accounts/photoSets.js";
import createRandomPostDates from "../accounts/randomPostDates.js";
import { redactString } from "../logging/AppLogger.js";
import hasBanTag from "../profile/tags/hasBanTag.js";
import markProfileAsBanned from "../profile/tags/markProfileAsBanned.js";
import markProfileGender from "../profile/tags/markProfileGender.js";
import CommentAccountProfileData from "../profiles/CommentAccountProfileData.js";
import { tryProfilePhoto } from "../../workflows/accounts/executeCommentAccountSetupWithProfile.js";

const facebookHome = "https://www.facebook.com/";
const facebookMe = `${facebookHome}me`;
const photoActions = { changeAvatar: "avatarCandidate", changeCover: "coverCandidate" };
const facebookActions = {
    changeName: changeFacebookName,
    changeAvatar: changeProfilePicture,
    changeCover: changeCoverPhoto,
    deletePosts: clearProfilePosts,
    publishPosts: publishProfilePostsWithDates,
};
const copyFields = new Set(["company", "profession", "university"]);

function safeText(value) {
    if (typeof value !== "string" && typeof value !== "number") return "";
    return redactString(value)
        .replace(/\b(?:https?|wss?):\/\/[^\s<>]+/gi, "[посилання]")
        .replace(/\b(fb_dtsg(?:_ag)?|lsd|jazoest|c_user|xs)\s*[=:]\s*[^,\s&]+/gi, "$1=[REDACTED]")
        .slice(0, 600);
}

function actionFailure(result) {
    const data = result.data;
    const mutation = data?.mutation ?? data;
    const meta = mutation?.errors?.[0] ?? mutation?.error ?? data?.errorMessage ?? result.failures?.[0]?.error;
    return [
        result.actionStatus ?? result.status,
        meta?.code ?? meta?.error_code ?? result.error?.code ?? result.httpStatus,
        meta?.error_user_msg ?? meta?.description ?? meta?.error_description ?? meta?.message ?? meta?.summary ?? meta,
        result.error?.message ?? result.error,
    ].map(safeText).filter((item, index, items) => item && items.indexOf(item) === index).join(" · ");
}

function parseName(value, persona) {
    const name = String(value ?? "").trim().replace(/\s+/g, " ");
    const firstName = persona.firstName.trim().replace(/\s+/g, " ");
    const boundary = name.startsWith(`${firstName} `) ? firstName.length : name.indexOf(" ");
    if (boundary < 1 || name.length > 200) throw new Error("Введіть ім’я та прізвище через пробіл");
    return { firstName: name.slice(0, boundary), lastName: name.slice(boundary + 1), gender: persona.gender };
}

function tagIds(profile) {
    return (profile.profile_tags ?? []).map((tag) => String(tag.id ?? tag.tag_id ?? "")).filter(Boolean);
}

export default class SemiautomaticAccountSetupSession {
    #session = null;
    #inFlight = null;
    #dismissal = null;
    #stopping = false;

    constructor({ guiService, copyText, profileActivityStore, provider = new CommentAccountProfileData(),
        actions = facebookActions }) {
        Object.assign(this, { guiService, copyText, profileActivityStore, provider, actions });
    }

    snapshot() {
        const { id, queue, remaining, active, assignment, failedProfileNo } = this.#session;
        return {
            id, queue: [...queue], remaining: { ...remaining }, failedProfileNo,
            active: active && {
                profileNo: active.profileNo, name: active.name, banned: active.banned,
                finalizing: Boolean(active.finalization), statuses: { ...active.statuses },
                publishLocked: active.publishLocked,
                persona: { ...assignment.persona },
                nameDraft: assignment.nameDraft,
            },
        };
    }

    async execute(action, input) {
        if (action === "close") return this.dismiss(input.sessionId);
        if (action === "prepare") await this.#dismissal;
        if (this.#stopping || this.#inFlight || this.#dismissal) throw new Error("Зачекайте на завершення поточної дії");
        if (action !== "prepare" && (!this.#session || input.sessionId !== this.#session.id)) {
            throw new Error("Сесію оформлення профілів не знайдено");
        }
        this.#inFlight = this.handle(action, input);
        try {
            return await this.#inFlight;
        } finally {
            this.#inFlight = null;
        }
    }

    async handle(action, input) {
        if (action === "prepare") {
            if (this.#session) throw new Error("Сесію оформлення профілів уже відкрито");
            await this.prepare(input);
            return { session: this.snapshot() };
        }
        try {
            await this.run(action, input);
            return { session: this.#session && this.snapshot(), error: null };
        } catch (error) {
            return { session: this.snapshot(), error: safeText(error.message) || "Не вдалося виконати дію" };
        }
    }

    async dismiss(sessionId) {
        if (!this.#session || this.#session.id !== sessionId) return { session: null };
        if (!this.#dismissal) {
            this.#dismissal = (async () => {
                await this.#inFlight?.catch(() => {});
                const { active, assignment } = this.#session;
                this.#session = null;
                assignment?.photoSet?.release();
                await active?.browser?.disconnect().catch(() => {});
            })().finally(() => { this.#dismissal = null; });
        }
        await this.#dismissal;
        return { session: null };
    }

    async shutdown() {
        this.#stopping = true;
        await this.#inFlight?.catch(() => {});
        await this.#dismissal;
        if (!this.#session) return;
        await this.closeActive();
        this.#session.assignment?.photoSet?.release();
        this.#session = null;
    }

    async prepare({ profiles, geo, namesGeo, companiesGeo, universitiesGeo, professionsGeo,
        maleCount, femaleCount, photosDirectory, profileNameNote }) {
        const queue = [...new Map((Array.isArray(profiles) ? profiles : [])
            .filter((profile) => /^\d+$/.test(String(profile?.profileNo ?? "")))
            .map(({ profileNo, name }) => [String(profileNo), { profileNo: String(profileNo), name: String(name ?? "") }])).values()];
        const total = maleCount + femaleCount;
        if (![maleCount, femaleCount].every((count) => Number.isInteger(count) && count >= 0)
            || total < 1 || total > queue.length) {
            throw new Error("Вкажіть кількість акаунтів у межах вибраних профілів");
        }
        if (!this.guiService.adsPower) throw new Error("AdsPower не підключено");
        const generated = await this.provider.getCommentAccountProfiles({
            geo, namesGeo, companiesGeo, universitiesGeo, professionsGeo, maleCount, femaleCount,
        });
        const personas = generated.profiles.map(({ gender, firstName, lastName, company, profession, university }) => ({
            gender, firstName, lastName, company, profession, university,
        }));
        this.#session = {
            id: randomUUID(), queue, personas, remaining: { male: maleCount, female: femaleCount },
            photosDirectory: String(photosDirectory ?? ""), note: String(profileNameNote ?? "").trim().replace(/\s+/g, " "),
            active: null, assignment: null, failedProfileNo: null,
        };
    }

    async run(action, input) {
        const session = this.#session;
        const { active, assignment } = session;
        if (action === "replace" && !active && session.failedProfileNo && session.queue.length > 1) {
            session.queue.shift();
            return this.openNext();
        }
        if (action === "start" && !active) return this.openNext();
        if (!active || input.profileNo !== active.profileNo) throw new Error("Активний профіль змінився");
        if (action === "start") return this.reopenActive(active);
        if (action === "finalize") return this.finalize(input.name);
        if (active.finalization) throw new Error("Завершіть збереження профілю");
        if (action === "replace") {
            if (!session.queue.length) throw new Error("У черзі немає профілю для заміни");
            assignment.nameDraft = String(input.name ?? assignment.nameDraft);
            await this.closeActive();
            return this.openNext();
        }
        if (action === "toggleBan") return this.toggleBan();
        if (action === "copy" && copyFields.has(input.field)) {
            return this.copyText(assignment.persona[input.field] ?? "");
        }
        if (Object.hasOwn(facebookActions, action)) return this.performFacebookAction(action, input.name);
        throw new Error("Невідома дія оформлення профілю");
    }

    async openNext() {
        if (this.#dismissal || this.#stopping) return;
        const session = this.#session;
        const next = session.queue[0];
        const persona = session.personas[0];
        if (!next || !persona) return;
        session.failedProfileNo = next.profileNo;
        if (!session.assignment) {
            const photoSet = await reserveNextPhotoSet(session.photosDirectory, persona.gender);
            session.assignment = { persona, photoSet, nameDraft: `${persona.firstName} ${persona.lastName}` };
        }

        const profile = await this.guiService.adsPower.getProfileByNo(next.profileNo);
        if (!profile.profile_id) throw new Error("У профілю відсутній ID AdsPower");
        if (this.#dismissal || this.#stopping) return;
        const opened = await this.launch(next.profileNo);
        session.failedProfileNo = null;
        session.queue.shift();
        session.active = {
            ...opened, profileNo: next.profileNo, profileId: profile.profile_id,
            name: String(profile.name ?? next.name), banned: hasBanTag(profile), statuses: {}, publishLocked: false,
            photoPaths: new Map(), unusedPhotoCandidates: new Set(),
        };
    }

    async reopenActive(active) {
        if (active.browser?.connected) {
            try {
                active.page = await this.guiService.navigateAdsPowerProfilePage(active.browser, active.page, facebookHome);
                return;
            } catch {
                if (active.browser.connected) throw new Error(`Не вдалося відкрити Facebook у профілі №${active.profileNo}`);
            }
        }
        if (this.#dismissal || this.#stopping) return;
        Object.assign(active, await this.launch(active.profileNo));
    }

    async launch(profileNo) {
        let started = false;
        try {
            return await this.guiService.openAdsPowerProfilePage(profileNo, {
                openUrl: facebookHome,
                onStarted: () => { started = true; },
            });
        } catch {
            if (started && !this.#dismissal) await this.guiService.closeAdsPowerProfile(profileNo).catch(() => {});
            throw new Error(`Не вдалося відкрити профіль №${profileNo} і вкладку Facebook`);
        }
    }

    async closeActive() {
        const { active } = this.#session;
        if (!active) return;
        try {
            await this.guiService.closeAdsPowerProfile(active.profileNo);
        } catch (error) {
            if (active.browser?.connected !== false) throw error;
        }
        this.#session.active = null;
        await active.browser?.disconnect().catch(() => {});
    }

    async toggleBan() {
        const { active } = this.#session;
        const { adsPower } = this.guiService;
        const profile = await adsPower.getProfileByNo(active.profileNo);
        if (hasBanTag(profile)) {
            await adsPower.updateProfileTags(active.profileId, tagIds(profile).filter((id) => id !== String(BAN_TAG_ID)), "1");
            active.banned = false;
            await this.profileActivityStore?.clearBanned(active.profileNo);
        } else {
            await markProfileAsBanned(adsPower, profile);
            active.banned = true;
        }
    }

    async performFacebookAction(action, name) {
        const { active, assignment } = this.#session;
        const { page } = active;
        try {
            if (Object.hasOwn(photoActions, action)) {
                active.statuses[action] = await this.changeProfilePhoto(action, active, assignment);
                return;
            }
            const options = await this.facebookActionOptions(action, name, active, assignment);
            if (action === "publishPosts") active.publishLocked = true;
            const result = await this.actions[action]({ page, ...options });
            if (action === "deletePosts" && result.success) {
                active.publishLocked = false;
                delete active.statuses.publishPosts;
            }
            active.statuses[action] = { ok: result.success === true, message: result.success ? "" : actionFailure(result) };
        } catch (error) {
            active.statuses[action] = { ok: false, message: safeText(error.message) };
        }
    }

    async facebookActionOptions(action, name, active, assignment) {
        const { page } = active;
        if (action === "changeName") {
            assignment.nameDraft = String(name ?? assignment.nameDraft);
            const { firstName, lastName } = parseName(assignment.nameDraft, assignment.persona);
            return { firstName, lastName };
        }
        if (action === "deletePosts") {
            await ensureFacebookPage(page, { url: facebookMe });
            return {};
        }
        if (active.publishLocked) throw new Error("Публікацію вже запускали. Перевірте пости у Facebook");
        const files = await this.readPhotoSet(assignment);
        const usedPaths = new Set(active.photoPaths.values());
        const postFiles = files.filter((filePath) => !usedPaths.has(filePath));
        if (!postFiles.length) throw new Error("Усі фото з набору вже використано для аватарки або обкладинки");
        const dates = createRandomPostDates(postFiles.length);
        await ensureFacebookPage(page, { url: facebookMe });
        return { posts: postFiles.map((filePath, index) => ({ mediaPaths: [filePath], targetDate: dates[index] })) };
    }

    async readPhotoSet(assignment) {
        if (!assignment.photoSet) {
            const folder = assignment.persona.gender === "female" ? "Woman" : "Man";
            throw new Error(`У вибраній папці немає вільного набору в ${folder}`);
        }
        const files = await listPhotoSetFiles(assignment.photoSet.path);
        if (!files.length) throw new Error("У наборі немає фото у форматі JPG, JPEG, PNG або WEBP");
        return files;
    }

    async changeProfilePhoto(action, active, assignment) {
        const { page, photoPaths, unusedPhotoCandidates } = active;
        const classified = classifyPhotoFiles(await this.readPhotoSet(assignment));
        const role = action === "changeAvatar" ? "avatar" : "cover";
        const usedPaths = new Set([...photoPaths].filter(([key]) => key !== role).map(([, filePath]) => filePath));
        const preferred = classified[photoActions[action]];
        const candidate = usedPaths.has(preferred) ? null : preferred;
        const fallbackPool = [...new Set([...classified.rest, ...unusedPhotoCandidates])];
        let result;
        const { step, unusedCandidate } = await tryProfilePhoto({
            page, role, candidate, fallbackPool, usedPaths,
            changeFn: async (currentPage, { imagePath }) => {
                if (!result) {
                    await currentPage.goto(facebookMe, { waitUntil: "domcontentloaded", timeout: 30000 });
                    await ensureFacebookPage(currentPage, { url: facebookMe });
                }
                result = await this.actions[action]({ page: currentPage, imagePath });
                return result;
            },
        });
        if (unusedCandidate) unusedPhotoCandidates.add(unusedCandidate);
        if (step.ok) {
            photoPaths.set(role, step.path);
            return { ok: true, message: "" };
        }
        return { ok: false, message: result && actionFailure(result) || step.reason || step.error || "Не вдалося оновити фото" };
    }

    async finalize(name) {
        const session = this.#session;
        const { active, assignment } = session;
        const { persona, photoSet } = assignment;
        const { adsPower } = this.guiService;
        if (!active.finalization) {
            const parsed = parseName(name, persona);
            const length = parsed.firstName.length + parsed.lastName.length + 3 + (session.note ? session.note.length + 1 : 0);
            if (length > 100) throw new Error("Назва профілю з приміткою має містити до 100 символів");
            const baseName = buildAdsPowerProfileName(parsed);
            const fullName = session.note ? `${baseName} ${session.note}` : baseName;
            active.finalization = { fullName, renamed: false, tagged: false, photoFolderRenamed: false };
        }
        const steps = active.finalization;
        if (!steps.renamed) {
            await this.guiService.updateAdsPowerProfileName(active.profileId, steps.fullName);
            steps.renamed = true;
            active.name = steps.fullName;
        }
        if (!steps.tagged) {
            const profile = await adsPower.getProfileByNo(active.profileNo);
            const targetId = String(persona.gender === "female" ? WOMAN_TAG_ID : MAN_TAG_ID);
            const oppositeId = String(persona.gender === "female" ? MAN_TAG_ID : WOMAN_TAG_ID);
            const ids = tagIds(profile);
            if (ids.includes(oppositeId)) {
                await adsPower.updateProfileTags(active.profileId, [...new Set([...ids.filter((id) => id !== oppositeId), targetId])], "1");
            } else {
                await markProfileGender(adsPower, profile, persona.gender);
            }
            steps.tagged = true;
        }
        if (photoSet && !steps.photoFolderRenamed) {
            await renamePhotoSet(photoSet.path, active.profileNo);
            steps.photoFolderRenamed = true;
            photoSet.release();
        }
        await this.closeActive();
        session.remaining[persona.gender] -= 1;
        session.personas.shift();
        session.assignment = null;
        return this.openNext();
    }
}
