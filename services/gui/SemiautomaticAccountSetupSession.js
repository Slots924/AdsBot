import { randomUUID } from "node:crypto";
import path from "node:path";

import { BAN_TAG_ID, MAN_TAG_ID, WOMAN_TAG_ID } from "../../config.js";
import changeFacebookName from "../../facebook/api-workflows/accounts/changeFacebookName.js";
import changeProfilePicture from "../../facebook/api-actions/profile/changeProfilePicture.js";
import changeCoverPhoto from "../../facebook/api-actions/profile/changeCoverPhoto.js";
import clearProfilePosts from "../../facebook/api-workflows/profile/clearProfilePosts.js";
import publishProfilePostsWithDates from "../../facebook/api-workflows/profile/publishProfilePostsWithDates.js";
import { ensureFacebookPage } from "../../facebook/api/runtime.js";
import buildAdsPowerProfileName from "../accounts/buildAdsPowerProfileName.js";
import { classifyPhotoFiles, listAvailablePhotoSets, listPhotoSetFiles, renamePhotoSet, reserveNextPhotoSet } from "../accounts/photoSets.js";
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
        const { id, queue, remaining, selected, opened, photos, groups } = this.#session;
        const photoQueue = photos[selected?.persona?.gender];
        return {
            id, remaining: { ...remaining }, groups,
            queue: queue.map(({ profileNo, name, groupId, groupName, banned, done }) =>
                ({ profileNo, name, groupId, groupName, banned, done })),
            canReplace: Boolean(this.nextEligible(selected)),
            active: selected && {
                profileNo: selected.profileNo, name: selected.name, banned: selected.banned, done: selected.done,
                finalizing: Boolean(selected.finalization), statuses: { ...selected.statuses },
                running: opened?.profileNo === selected.profileNo && opened.browser?.connected !== false,
                publishLocked: selected.publishLocked,
                persona: selected.persona && { ...selected.persona },
                nameDraft: selected.nameDraft,
                canFinalize: Boolean(selected.persona && remaining[selected.persona.gender] > 0 && !selected.done && !selected.banned),
                photoFolder: selected.done ? selected.usedPhotoFolder : photoQueue?.current?.name,
                photoOptions: selected.done ? [] : photoQueue?.options,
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
            try {
                await this.prepare(input);
                return { session: this.snapshot() };
            } catch (error) {
                this.releasePhotos();
                this.#session = null;
                throw error;
            }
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
                const { opened } = this.#session;
                this.releasePhotos();
                this.#session = null;
                await opened?.browser?.disconnect().catch(() => {});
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
        try {
            await this.closeOpened();
        } finally {
            this.releasePhotos();
            this.#session = null;
        }
    }

    releasePhotos() {
        for (const queue of Object.values(this.#session?.photos ?? {})) queue.current?.release();
    }

    async prepare({ profiles, geo, namesGeo, companiesGeo, universitiesGeo, professionsGeo,
        maleCount, femaleCount, photosDirectory, profileNameNote }) {
        const queue = [...new Map((Array.isArray(profiles) ? profiles : [])
            .filter((profile) => /^\d+$/.test(String(profile?.profileNo ?? "")))
            .map(({ profileNo, name, groupId, groupName, tags }) => [String(profileNo), {
                profileNo: String(profileNo), name: String(name ?? ""),
                groupId: String(groupId ?? ""), groupName: String(groupName ?? ""),
                banned: hasBanTag({ profile_tags: tags }), done: false,
                statuses: {}, publishLocked: false, photoPaths: new Map(), unusedPhotoCandidates: new Set(),
            }])).values()];
        const total = maleCount + femaleCount;
        if (![maleCount, femaleCount].every((count) => Number.isInteger(count) && count >= 0)
            || total < 1 || total > queue.length) {
            throw new Error("Вкажіть кількість акаунтів у межах вибраних профілів");
        }
        if (!this.guiService.adsPower) throw new Error("AdsPower не підключено");
        this.#session = {
            id: randomUUID(), queue, remaining: { male: maleCount, female: femaleCount },
            regions: { geo, namesGeo, companiesGeo, universitiesGeo, professionsGeo },
            photosDirectory: String(photosDirectory ?? ""), note: String(profileNameNote ?? "").trim().replace(/\s+/g, " "),
            selected: null, opened: null, photos: { male: {}, female: {} }, groups: null,
        };
        await this.select(this.nextEligible(null) ?? queue[0]);
    }

    async run(action, input) {
        const session = this.#session;
        const { selected } = session;
        if (input.profileNo !== selected?.profileNo) throw new Error("Вибраний профіль змінився");
        if (action === "finalize") return this.finalize(selected, input.name);
        if (selected.finalization) throw new Error("Завершіть збереження профілю");
        this.saveNameDraft(selected, input.name);
        if (action === "select") return this.select(this.findRow(input.targetProfileNo));
        if (action === "replace") {
            const next = this.nextEligible(selected);
            if (next) await this.select(next);
            return;
        }
        if (action === "groups") {
            session.groups = await this.guiService.refreshAdsPowerGroups();
            return;
        }
        if (action === "editProfile") return this.editProfile(this.findRow(input.targetProfileNo), input);
        if (action === "toggleBan") return this.toggleBan(selected);
        if (action === "copy" && copyFields.has(input.field) && selected.persona) {
            return this.copyText(selected.persona[input.field] ?? "");
        }
        if (!this.isEligible(selected) || !selected.persona) throw new Error("Цей профіль недоступний для оформлення");
        if (action === "start") return this.start(selected);
        if (action === "regenerate") return this.regenerate(selected, input.field);
        if (action === "photoOptions") return this.updatePhotoQueue(selected.persona.gender);
        if (action === "choosePhoto") return this.choosePhoto(selected.persona.gender, input.folder);
        if (Object.hasOwn(facebookActions, action)) {
            if (session.opened?.profileNo !== selected.profileNo || session.opened.browser?.connected === false) {
                throw new Error("Спочатку запустіть вибраний профіль");
            }
            return this.performFacebookAction(action, selected, session.opened.page);
        }
        throw new Error("Невідома дія оформлення профілю");
    }

    findRow(profileNo) {
        const row = this.#session.queue.find((item) => item.profileNo === profileNo);
        if (!row) throw new Error("Профіль відсутній у черзі");
        return row;
    }

    isEligible(row) {
        if (!row || row.done || row.banned) return false;
        const { remaining } = this.#session;
        return row.persona ? remaining[row.persona.gender] > 0 : remaining.male + remaining.female > 0;
    }

    nextEligible(row) {
        const { queue } = this.#session;
        return queue.slice(queue.indexOf(row) + 1).find((item) => this.isEligible(item));
    }

    saveNameDraft(row, name) {
        if (row?.persona && !row.done && name !== undefined) row.nameDraft = String(name).slice(0, 200);
    }

    async select(row) {
        const session = this.#session;
        session.selected = row;
        if (!row || row.done) return;
        if (!row.persona && session.remaining.male + session.remaining.female > 0) {
            const gender = session.remaining.male > 0 ? "male" : "female";
            const { profiles: [persona] } = await this.provider.getCommentAccountProfiles({
                ...session.regions, maleCount: Number(gender === "male"), femaleCount: Number(gender === "female"),
            });
            if (!persona || persona.gender !== gender) throw new Error("Не вдалося підібрати дані профілю");
            const { firstName, lastName, company, profession, university } = persona;
            row.persona = { gender, firstName, lastName, company, profession, university };
            row.nameDraft = `${firstName} ${lastName}`;
        }
        if (row.persona && !session.photos[row.persona.gender].options) await this.updatePhotoQueue(row.persona.gender);
    }

    async regenerate(row, field) {
        if (field !== "name" && !copyFields.has(field)) throw new Error("Невідоме поле профілю");
        const value = await this.provider.getAlternativeField(field, {
            ...this.#session.regions, gender: row.persona.gender,
            current: field === "name" ? row.nameDraft : row.persona[field],
        });
        if (field === "name") {
            const { firstName, lastName } = value;
            Object.assign(row.persona, { firstName, lastName });
            row.nameDraft = `${firstName} ${lastName}`;
        } else {
            row.persona[field] = value;
        }
    }

    async updatePhotoQueue(gender) {
        const { photos, photosDirectory } = this.#session;
        const queue = photos[gender];
        const options = { numbered: true, current: queue.current };
        const sets = await listAvailablePhotoSets(photosDirectory, gender, options);
        if (queue.current && !sets.some((set) => set.path === queue.current.path)) {
            queue.current.release();
            queue.current = null;
        }
        queue.current ??= await reserveNextPhotoSet(photosDirectory, gender, { numbered: true });
        queue.options = sets.map((set) => set.name);
    }

    async choosePhoto(gender, name) {
        if (typeof name !== "string" || !/^\d+$/.test(name)) throw new Error("Виберіть номерну папку фото");
        const { photos, photosDirectory } = this.#session;
        const queue = photos[gender];
        if (queue.current?.name !== name) {
            const next = await reserveNextPhotoSet(photosDirectory, gender, { numbered: true, name });
            if (!next) {
                await this.updatePhotoQueue(gender);
                throw new Error("Ця папка фото більше недоступна");
            }
            queue.current?.release();
            queue.current = next;
        }
        await this.updatePhotoQueue(gender);
        if (queue.current?.name !== name) throw new Error("Ця папка фото більше недоступна");
    }

    async readProfile(row) {
        const profile = await this.guiService.adsPower.getProfileByNo(row.profileNo);
        if (!profile?.profile_id) throw new Error("У профілю відсутній ID AdsPower");
        row.name = String(profile.name ?? row.name);
        row.groupId = String(profile.group_id ?? row.groupId);
        row.groupName = String(profile.group_name ?? row.groupName);
        row.banned = hasBanTag(profile);
        return profile;
    }

    async editProfile(row, input) {
        const name = String(input.profileName ?? "").trim();
        const groupId = String(input.groupId ?? "");
        if (!name || name.length > 100) throw new Error("Введіть назву профілю до 100 символів");
        const group = this.#session.groups?.find((item) => item.groupId === groupId);
        if (groupId !== row.groupId && !group) throw new Error("Виберіть групу AdsPower зі списку");
        const previousGroupId = row.groupId;
        const profile = await this.readProfile(row);
        if (name !== row.name) {
            try {
                await this.guiService.updateAdsPowerProfileName(profile.profile_id, name);
                row.name = name;
            } catch (error) {
                throw new Error(`Не вдалося зберегти назву. ${safeText(error.message)}`);
            }
        }
        if (groupId !== previousGroupId && groupId !== row.groupId) {
            try {
                await this.guiService.moveAdsPowerProfiles([profile.profile_id], groupId);
                row.groupId = groupId;
                row.groupName = group.groupName;
                await this.profileActivityStore?.syncProfileGroups?.([{
                    ...profile, name: row.name, group_id: groupId, group_name: row.groupName,
                }]);
            } catch (error) {
                throw new Error(`Не вдалося зберегти групу. ${safeText(error.message)}`);
            }
        }
    }

    async start(row) {
        const session = this.#session;
        if (session.opened?.profileNo === row.profileNo) return this.reopenActive(session.opened);
        await this.readProfile(row);
        if (row.banned) throw new Error("Профіль забанений");
        if (this.#dismissal || this.#stopping) return;
        await this.closeOpened();
        session.opened = { ...await this.launch(row.profileNo), profileNo: row.profileNo };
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

    async closeOpened() {
        const { opened } = this.#session;
        if (!opened) return;
        try {
            await this.guiService.closeAdsPowerProfile(opened.profileNo);
        } catch (error) {
            if (opened.browser?.connected !== false) throw error;
        }
        this.#session.opened = null;
        await opened.browser?.disconnect().catch(() => {});
    }

    async toggleBan(row) {
        const { adsPower } = this.guiService;
        const profile = await this.readProfile(row);
        if (row.banned) {
            await adsPower.updateProfileTags(profile.profile_id, tagIds(profile).filter((id) => id !== String(BAN_TAG_ID)), "1");
            row.banned = false;
            await this.profileActivityStore?.clearBanned(row.profileNo);
        } else {
            await markProfileAsBanned(adsPower, profile);
            row.banned = true;
        }
    }

    async performFacebookAction(action, row, page) {
        const { persona } = row;
        const photoSet = this.#session.photos[persona.gender].current;
        try {
            if (Object.hasOwn(photoActions, action)) {
                row.statuses[action] = await this.changeProfilePhoto(action, row, page, photoSet);
                return;
            }
            const options = await this.facebookActionOptions(action, row, page, photoSet);
            if (action === "publishPosts") row.publishLocked = true;
            const result = await this.actions[action]({ page, ...options });
            if (action === "deletePosts" && result.success) {
                row.publishLocked = false;
                delete row.statuses.publishPosts;
            }
            row.statuses[action] = { ok: result.success === true, message: result.success ? "" : actionFailure(result) };
        } catch (error) {
            row.statuses[action] = { ok: false, message: safeText(error.message) };
        }
    }

    async facebookActionOptions(action, row, page, photoSet) {
        if (action === "changeName") {
            const { firstName, lastName } = parseName(row.nameDraft, row.persona);
            return { firstName, lastName };
        }
        if (action === "deletePosts") {
            await ensureFacebookPage(page, { url: facebookMe });
            return {};
        }
        if (row.publishLocked) throw new Error("Публікацію вже запускали. Перевірте пости у Facebook");
        const files = await this.readPhotoSet(photoSet, row.persona.gender);
        const usedPaths = new Set(row.photoPaths.values());
        const postFiles = files.filter((filePath) => !usedPaths.has(filePath));
        if (!postFiles.length) throw new Error("Усі фото з набору вже використано для аватарки або обкладинки");
        const dates = createRandomPostDates(postFiles.length);
        await ensureFacebookPage(page, { url: facebookMe });
        return { posts: postFiles.map((filePath, index) => ({ mediaPaths: [filePath], targetDate: dates[index] })) };
    }

    async readPhotoSet(photoSet, gender) {
        if (!photoSet) {
            const folder = gender === "female" ? "Woman" : "Man";
            throw new Error(`У вибраній папці немає вільного набору в ${folder}`);
        }
        const files = await listPhotoSetFiles(photoSet.path);
        if (files.length < 2) throw new Error("У наборі потрібно щонайменше два фото у форматі JPG, JPEG, PNG або WEBP");
        return files;
    }

    async changeProfilePhoto(action, row, page, photoSet) {
        const { photoPaths, unusedPhotoCandidates } = row;
        const classified = classifyPhotoFiles(await this.readPhotoSet(photoSet, row.persona.gender));
        const role = action === "changeAvatar" ? "avatar" : "cover";
        const usedPaths = new Set([...photoPaths].filter(([key]) => key !== role).map(([, filePath]) => filePath));
        const preferred = classified[photoActions[action]];
        const candidate = usedPaths.has(preferred) ? null : preferred;
        const fallbackPool = [...new Set([...classified.rest, ...classified.all.filter((file) => unusedPhotoCandidates.has(file))])];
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

    async finalize(row, name) {
        const session = this.#session;
        if (!row.persona || !this.isEligible(row)) throw new Error("Цей профіль недоступний для завершення");
        const { persona } = row;
        const queue = session.photos[persona.gender];
        if (!row.finalization) {
            this.saveNameDraft(row, name);
            const parsed = parseName(row.nameDraft, persona);
            const length = parsed.firstName.length + parsed.lastName.length + 3 + (session.note ? session.note.length + 1 : 0);
            if (length > 100) throw new Error("Назва профілю з приміткою має містити до 100 символів");
            const profile = await this.readProfile(row);
            if (row.banned) throw new Error("Профіль забанений");
            const baseName = buildAdsPowerProfileName(parsed);
            const fullName = session.note ? `${baseName} ${session.note}` : baseName;
            if (queue.current) await this.readPhotoSet(queue.current, persona.gender);
            row.finalization = { fullName, profileId: profile.profile_id, photoSet: queue.current };
        }
        const steps = row.finalization;
        if (!steps.renamed) {
            await this.guiService.updateAdsPowerProfileName(steps.profileId, steps.fullName);
            steps.renamed = true;
            row.name = steps.fullName;
        }
        if (!steps.tagged) {
            const { adsPower } = this.guiService;
            const profile = await adsPower.getProfileByNo(row.profileNo);
            const targetId = String(persona.gender === "female" ? WOMAN_TAG_ID : MAN_TAG_ID);
            const oppositeId = String(persona.gender === "female" ? MAN_TAG_ID : WOMAN_TAG_ID);
            const ids = tagIds(profile);
            if (ids.includes(oppositeId)) {
                await adsPower.updateProfileTags(steps.profileId, [...new Set([...ids.filter((id) => id !== oppositeId), targetId])], "1");
            } else if (!ids.includes(targetId)) {
                await markProfileGender(adsPower, profile, persona.gender);
            }
            steps.tagged = true;
        }
        if (steps.photoSet && !row.usedPhotoFolder) {
            row.usedPhotoFolder = path.basename(await renamePhotoSet(steps.photoSet.path, row.profileNo));
            steps.photoSet.release();
            queue.current = null;
            queue.options = null;
        }
        if (session.opened?.profileNo === row.profileNo) await this.closeOpened();
        session.remaining[persona.gender] -= 1;
        row.done = true;
        delete row.finalization;
        try {
            if (!queue.options) await this.updatePhotoQueue(persona.gender);
        } finally {
            const next = this.nextEligible(row);
            if (next && !this.#dismissal && !this.#stopping) await this.select(next);
        }
    }
}
