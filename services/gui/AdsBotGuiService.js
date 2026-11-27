import { isUnavailableCampaign, clearUnavailableCampaignStatistics } from "../campaigns/campaignVisibility.js";
import AdsPower from "../../classes/AdsPower.js";
import puppeteer from "puppeteer-core";
import FacebookBackendService
    from "../../facebook/services/FacebookBackendService.js";
import runCommentingScenario
    from "../../scenarios/runCommentingScenario.js";
import runParallelCommentingScenario
    from "../../scenarios/runParallelCommentingScenario.js";
import runSelectedProfilesCommentingScenario
    from "../../scenarios/runSelectedProfilesCommentingScenario.js";
import runParallelCommentAccountSetupScenario
    from "../../scenarios/runParallelCommentAccountSetupScenario.js";
import executeCommentAccountApiSetupWithProfile
    from "../../workflows/accounts/executeCommentAccountApiSetupWithProfile.js";
import executeCommentAccountAutouploadSetupWithProfile from "../../workflows/accounts/executeCommentAccountAutouploadSetupWithProfile.js";
import runCommentReactionsScenario
    from "../../scenarios/runCommentReactionsScenario.js";
import runCommentAccountHealthScenario
    from "../../scenarios/runCommentAccountHealthScenario.js";
import syncFacebookApiClientFromAdsPowerProfile
    from "../../facebook/workflows/syncFacebookApiClientFromAdsPowerProfile.js";
import CommentAccountProfileData
    from "../profiles/CommentAccountProfileData.js";
import AdsPowerGroupService
    from "../adspower/AdsPowerGroupService.js";
import CreativeManager from "../creatives/CreativeManager.js";
import { prepareCommentsForCampaign }
    from "../creatives/prepareCreativeForCampaign.js";
import applyCreativeFont from "../creatives/applyCreativeFont.js";
import { prepareCreativeTest } from "../creatives/creativeTest.js";
import { defaultProfileActivityStore, profileActivityTypes } from "../profile/ProfileActivityStore.js";


const disableReasons = new Map([
    [0, "Причину не вказано"],
    [1, "Порушення рекламної політики або перевірка цілісності"],
    [2, "Перевірка рекламної політики"],
    [3, "Ризик або проблема з оплатою"],
    [4, "Вимкнений сірий акаунт"],
    [5, "Додаткова перевірка Meta"],
    [6, "Перевірка цілісності бізнесу"],
    [7, "Рекламний акаунт закрито назавжди"],
    [8, "Неактивний акаунт реселера"],
    [9, "Вимкнено через тривалу неактивність"],
    [10, "Обмеження UMG"],
    [11, "Порушення політики цілісності Business Manager"],
    [12, "Неправдиве представлення рекламного акаунта"],
    [13, "Відсутній ідентифікатор юридичної особи"],
]);


function createGuiError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
}


function normalizeLogger(logger) {
    if (typeof logger?.child === "function") {
        return logger;
    }

    return {
        info: typeof logger?.info === "function"
            ? logger.info.bind(logger)
            : console.info.bind(console),
        warn: typeof logger?.warn === "function"
            ? logger.warn.bind(logger)
            : console.warn.bind(console),
        error: typeof logger?.error === "function"
            ? logger.error.bind(logger)
            : console.error.bind(console),
    };
}


function formatAdAccount(account) {
    const accountStatus = Number(account.accountStatus);
    const disableReasonCode = account.disableReason === null
        ? null
        : Number(account.disableReason);

    return {
        id: account.id,
        accountId: account.accountId,
        name: account.name || "Без назви",
        accountStatus,
        status: accountStatus === 1
            ? "active"
            : accountStatus === 2
            ? "disabled"
            : "other",
        disableReason: {
            code: disableReasonCode,
            label: disableReasonCode === null
                ? "Не вказано"
                : disableReasons.get(disableReasonCode)
                    ?? `Невідома причина Meta (${disableReasonCode})`,
        },
        currency: account.currency ?? null,
        timezoneName: account.timezoneName ?? null,
        timezoneOffsetHoursUtc: account.timezoneOffsetHoursUtc ?? null,
        createdTime: account.createdTime ?? null,
        amountSpent: account.amountSpent ?? null,
        balance: account.balance ?? null,
        spendCap: account.spendCap ?? null,
        defaultDsaBeneficiary: account.defaultDsaBeneficiary ?? null,
        defaultDsaPayor: account.defaultDsaPayor ?? null,
        owner: account.owner ?? null,
        business: account.business ?? null,
    };
}


function numberOrZero(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}


function formatCampaigns({ campaigns = [], insights = [] }) {
    const insightByCampaignId = new Map(
        insights.map((insight) => [String(insight.campaignId), insight])
    );

    return campaigns
        .filter((campaign) => ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED"].includes(
            String(campaign.effectiveStatus ?? "").toUpperCase()
        ))
        .map((campaign) => {
            const insight = insightByCampaignId.get(String(campaign.id));
            const leadAction = insight?.actions?.find(
                (action) => action.action_type === "lead"
            );
            const leads = numberOrZero(leadAction?.value);
            const spend = numberOrZero(insight?.spend);
            const impressions = numberOrZero(insight?.impressions);
            const clicks = numberOrZero(insight?.clicks);

            return {
                id: campaign.id,
                name: campaign.name || "Без назви",
                status: campaign.status ?? null,
                effectiveStatus: campaign.effectiveStatus ?? null,
                leads,
                spend,
                costPerLead: leads > 0 ? spend / leads : null,
                impressions,
                clicks,
                cpm: impressions > 0 ? spend / impressions * 1000 : null,
                ctr: impressions > 0 ? clicks / impressions * 100 : null,
            };
        })
        .map(clearUnavailableCampaignStatistics)
        .sort((left, right) => {
            const statusOrder = { ACTIVE: 0, PAUSED: 1, DELETED: 2, ARCHIVED: 3 };
            const deletedDifference = (statusOrder[left.effectiveStatus] ?? 4)
                - (statusOrder[right.effectiveStatus] ?? 4);
            const activeDifference = Number(right.effectiveStatus === "ACTIVE")
                - Number(left.effectiveStatus === "ACTIVE");
            return deletedDifference || activeDifference || left.name.localeCompare(
                right.name,
                "uk-UA",
                { numeric: true, sensitivity: "base" }
            );
        });
}


export default class AdsBotGuiService {
    #facebookBackend;
    #facebookBackendFactory;
    #facebookBackendOptions;
    #creativeManager;
    #creativeManagerFactory;
    #runCommentingScenario;
    #runParallelCommentingScenario;
    #profileActivityStore;
    #accountStatuses = new Map();
    #activeAccountCheck = null;


    constructor({
        facebookBackend,
        facebookBackendFactory = FacebookBackendService.create,
        facebookBackendOptions = {},
        adsPowerGroupService,
        adsPower,
        creativeManager = null,
        creativeManagerFactory = () => new CreativeManager(),
        runCommentingScenarioFn = runCommentingScenario,
        runParallelCommentingScenarioFn = runParallelCommentingScenario,
        reportsDirectory = "./data/reports",
        logger,
        profileActivityStore = defaultProfileActivityStore,
    } = {}) {
        if (!facebookBackend) {
            throw createGuiError(
                "Не передано FacebookBackendService",
                "GUI_BACKEND_CONFIG_ERROR"
            );
        }

        this.#facebookBackend = facebookBackend;
        this.#facebookBackendFactory = facebookBackendFactory;
        this.#facebookBackendOptions = facebookBackendOptions;
        this.adsPower = adsPower;
        this.adsPowerGroupService = adsPowerGroupService;
        this.#creativeManager = creativeManager;
        this.#creativeManagerFactory = creativeManagerFactory;
        this.#runCommentingScenario = runCommentingScenarioFn;
        this.#runParallelCommentingScenario = runParallelCommentingScenarioFn;
        this.#profileActivityStore = profileActivityStore;
        this.reportsDirectory = reportsDirectory;
        this.logger = normalizeLogger(logger);
    }


    static async create({
        facebookBackendFactory = FacebookBackendService.create,
        facebookBackendOptions = {},
        adsPower = new AdsPower(),
        groupsFile,
        ...options
    } = {}) {
        facebookBackendOptions = {
            ...facebookBackendOptions,
            facebookApiClientsOptions: { ...facebookBackendOptions.facebookApiClientsOptions, adsPower },
        };
        const facebookBackend = await facebookBackendFactory(
            facebookBackendOptions
        );
        const adsPowerGroupService = new AdsPowerGroupService({
            adsPower,
            ...(groupsFile ? { groupsFile } : {}),
        });

        return new AdsBotGuiService({
            ...options,
            facebookBackend,
            facebookBackendFactory,
            facebookBackendOptions,
            adsPower,
            adsPowerGroupService,
        });
    }


    async getAccounts() {
        this.logger.info("Перевіряємо Facebook-акаунти…");
        const accounts = await this.#facebookBackend.getAccounts();
        this.#accountStatuses = new Map(
            accounts.map((account) => [account.accountKey, account.status])
        );
        return accounts;
    }


    async refreshAccounts() {
        this.logger.info("Перечитуємо accounts.json і оновлюємо статуси…");
        const candidate = await this.#facebookBackendFactory(
            this.#facebookBackendOptions
        );
        const accounts = await candidate.getAccounts();

        this.#facebookBackend = candidate;
        this.#accountStatuses = new Map(
            accounts.map((account) => [account.accountKey, account.status])
        );
        this.logger.info(`Оновлено Facebook-акаунтів: ${accounts.length}`);
        return accounts;
    }


    async reloadFacebookBackend() {
        this.#facebookBackend = await this.#facebookBackendFactory(
            this.#facebookBackendOptions
        );
    }


    async checkAccount(accountKey) {
        const accountStatus = await this.#facebookBackend.getAccountStatus(
            accountKey
        );
        this.#accountStatuses.set(accountStatus.accountKey, accountStatus.status);
        return accountStatus;
    }


    async checkActiveAccounts() {
        if (this.#activeAccountCheck) return this.#activeAccountCheck;

        const activeAccountKeys = [...this.#accountStatuses.entries()]
            .filter(([, status]) => status === "active")
            .map(([accountKey]) => accountKey);

        this.#activeAccountCheck = Promise.all(
            activeAccountKeys.map((accountKey) => this.checkAccount(accountKey))
        ).finally(() => {
            this.#activeAccountCheck = null;
        });

        return this.#activeAccountCheck;
    }


    async syncFacebookApiClientFromAdsPowerProfile(options = {}) {
        return syncFacebookApiClientFromAdsPowerProfile({
            adsPower: this.adsPower,
            ...options,
        });
    }


    async getAdsPowerProfileOpenState(profileNo) {
        const states = await this.getAdsPowerProfileOpenStates([profileNo]);
        return states.get(String(profileNo ?? "").trim()) ?? null;
    }


    async getAdsPowerProfileOpenStates(profileNos) {
        const normalizedProfileNos = [...new Set((profileNos ?? [])
            .map((profileNo) => String(profileNo ?? "").trim())
            .filter(Boolean))];
        const states = new Map(normalizedProfileNos.map((profileNo) => [
            profileNo,
            null,
        ]));
        if (normalizedProfileNos.length === 0) return states;

        const profiles = await this.adsPower.getProfilesByNo(normalizedProfileNos);
        const profileNoById = new Map(profiles.map((profile) => [
            String(profile.profile_id ?? "").trim(),
            String(profile.profile_no ?? "").trim(),
        ]).filter(([profileId, profileNo]) => profileId && profileNo));
        if (profileNoById.size === 0) return states;

        const activeProfiles = await this.adsPower.getCloudProfileStatus(
            [...profileNoById.keys()]
        );
        const activeIds = new Set(activeProfiles.map((profile) => (
            String(profile.user_id ?? "").trim()
        )));
        for (const [profileId, profileNo] of profileNoById) {
            states.set(profileNo, activeIds.has(profileId));
        }
        return states;
    }


    async openAdsPowerProfile(profileNo, { windowSize = null, restoreLastOpenedTabs = true, openUrl = "" } = {}) {
        const opened = await this.openAdsPowerProfilePage(profileNo, { windowSize, restoreLastOpenedTabs, openUrl });
        await opened.browser?.disconnect();
        return { isOpen: true };
    }


    async openAdsPowerProfilePage(profileNo, { windowSize = null, restoreLastOpenedTabs = true, openUrl = "", onStarted } = {}) {
        const browserData = await this.adsPower.openProfile(profileNo, {
            browserMode: "visible",
            restoreLastOpenedTabs,
            proxyDetection: true,
            ...(windowSize ? { launchArgs: [`--window-size=${windowSize.width},${windowSize.height}`] } : {}),
        });
        onStarted?.();
        if (!openUrl) return {};

        const browser = await puppeteer.connect({ browserWSEndpoint: browserData.ws.puppeteer, defaultViewport: null });
        try {
            const page = await this.navigateAdsPowerProfilePage(browser, null, openUrl);
            return { browser, page };
        } catch (error) {
            await browser.disconnect();
            throw error;
        }
    }


    async navigateAdsPowerProfilePage(browser, currentPage, url) {
        const navigate = async (page) => {
            await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
            await page.bringToFront();
            return page;
        };
        if (currentPage && !currentPage.isClosed()) {
            try {
                return await navigate(currentPage);
            } catch (error) {
                if (!browser.connected) throw error;
            }
        }
        const page = await browser.newPage();
        try {
            return await navigate(page);
        } catch (error) {
            await page.close().catch(() => {});
            throw error;
        }
    }


    async closeAdsPowerProfile(profileNo) {
        await this.adsPower.closeProfile(profileNo);
        return { isOpen: false };
    }


    async #assertActiveAccount(accountKey) {
        if (!this.#accountStatuses.has(accountKey)) {
            await this.getAccounts();
        }

        if (this.#accountStatuses.get(accountKey) !== "active") {
            throw createGuiError(
                "Facebook-акаунт неактивний або його статус не перевірено",
                "FACEBOOK_ACCOUNT_NOT_ACTIVE"
            );
        }
    }


    async getFanPages(accountKey, options = {}) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info(`Завантажуємо фанпейджі: ${accountKey}`);
        const fanPages = await this.#facebookBackend.getFanPages(
            accountKey,
            options
        );
        this.logger.info(`Знайдено доступних фанпейджів: ${fanPages.length}`);
        return fanPages;
    }


    async getFanPageList(accountKey, options = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getFanPageList(accountKey, options);
    }


    async getFanPageDetails(options = {}) {
        await this.#assertActiveAccount(options.accountKey);
        return this.#facebookBackend.getFanPageDetails(
            options.accountKey,
            options
        );
    }


    async getPageSnapshot({ accountKey, pageId }, previous = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getPageSnapshot(accountKey, { pageId, ...previous });
    }

    async getPageSnapshotImages(accountKey, snapshot) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getPageSnapshotImages(accountKey, snapshot);
    }


    async getPageRebuildRequirements(options = {}) {
        await this.#assertActiveAccount(options.accountKey);
        return this.#facebookBackend.getPageRebuildRequirements(options);
    }


    async rebuildPageFromFolder(options = {}, onProgress, signal) {
        await this.#assertActiveAccount(options.accountKey);
        return this.#facebookBackend.rebuildPageFromFolder(
            options,
            onProgress,
            signal
        );
    }


    async getAdAccounts(accountKey) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info(`Завантажуємо рекламні акаунти: ${accountKey}`);
        const accounts = await this.#facebookBackend.getAdAccounts(accountKey);
        return accounts.map(formatAdAccount);
    }


    async getAdCampaigns(accountKey, adAccountId, datePreset = "today") {
        await this.#assertActiveAccount(accountKey);
        this.logger.info(
            `Завантажуємо кампанії ${adAccountId} за період ${datePreset}…`
        );
        const result = await this.#facebookBackend.getAdCampaigns(
            accountKey,
            adAccountId,
            datePreset
        );
        const campaigns = formatCampaigns(result);
        this.logger.info(`Знайдено кампаній: ${campaigns.length}`);
        return {
            adAccountId,
            datePreset,
            campaigns,
        };
    }


    async getAdCampaignList(accountKey, adAccountId, options) {
        await this.#assertActiveAccount(accountKey);
        const sourceCampaigns = await this.#facebookBackend.getAdCampaignList(
            accountKey,
            adAccountId,
            options
        );
        const campaigns = formatCampaigns({ campaigns: sourceCampaigns });
        this.logger.info(`Знайдено кампаній: ${campaigns.length}`);
        return campaigns;
    }

    async getAdCampaign(accountKey, campaignId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getAdCampaign(accountKey, campaignId);
    }

    async getCampaignAdSets(accountKey, campaignId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getCampaignAdSets(accountKey, campaignId);
    }

    async getRejectedAdSets(accountKey, adAccountId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getRejectedAdSets(accountKey, adAccountId);
    }

    async getRejectedAdSetCount(accountKey, adAccountId, campaignId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getRejectedAdSetCount(accountKey, adAccountId, campaignId);
    }

    async getRejectedAdSetIds(accountKey, adAccountId, campaignId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getRejectedAdSetIds(accountKey, adAccountId, campaignId);
    }

    async getCampaignAdSetInsights(accountKey, campaignId, datePreset, context) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getCampaignAdSetInsights(accountKey, campaignId, datePreset, context);
    }

    async duplicateAdSet(accountKey, input, context) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.duplicateAdSet(accountKey, input, context);
    }

    async setAdSetStatus(accountKey, input) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.setAdSetStatus(accountKey, input);
    }

    async deleteAdSet(accountKey, input) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.deleteAdSet(accountKey, input);
    }


    async getAdCampaignStatistics(
        accountKey,
        adAccountId,
        datePreset = "today",
        campaigns = [],
        context = null
    ) {
        await this.#assertActiveAccount(accountKey);
        const campaignIds = campaigns.filter((campaign) => !isUnavailableCampaign(campaign)
            && !campaign.missingFromActiveList && !campaign.missingFromFullList)
            .map((campaign) => String(campaign.id));
        const insights = campaignIds.length > 0
            ? await this.#facebookBackend.getAdCampaignInsights(
                accountKey, adAccountId, datePreset, campaignIds, context
            )
            : [];
        return {
            adAccountId,
            datePreset,
            campaigns: formatCampaigns({ campaigns, insights }),
        };
    }


    async setAdCampaignStatus(accountKey, campaignId, status) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.setAdCampaignStatus(
            accountKey,
            campaignId,
            status
        );
    }


    async renameAdCampaign(accountKey, campaignId, name) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.renameAdCampaign(accountKey, campaignId, name);
    }


    async deleteAdCampaign(accountKey, campaignId) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.deleteAdCampaign(accountKey, campaignId);
    }


    async getAdCampaignSpend(accountKey, adAccountId, range) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getAdCampaignSpend(
            accountKey,
            adAccountId,
            range
        );
    }


    async getPagePosts({ accountKey, pageId, limit = 5 } = {}) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info(`Завантажуємо нові пости фанпейджі ${pageId}…`);
        return this.#facebookBackend.getPagePosts(accountKey, {
            pageId,
            limit,
        });
    }


    async getPagePostsWithLinks({ accountKey, pageId, limit = 5, includeAll = false } = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getLatestPagePostsWithLinks(accountKey, { pageId, limit, ...(includeAll ? { includeAll } : {}) });
    }


    async getPagePostComments({ accountKey, ...options } = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getPagePostComments(accountKey, options);
    }


    async getPagePostsSignature({ accountKey, pageId, limit = 5 } = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getPagePostsSignature(accountKey, {
            pageId,
            limit,
        });
    }


    async deletePagePosts({ accountKey, pageId, posts } = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.deletePagePosts(accountKey, { pageId, posts });
    }


    async getAdPixels({ accountKey, adAccountId } = {}) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.getAdPixels(accountKey, adAccountId);
    }


    async preflightLeadCampaign({ accountKey, ...options } = {}) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info("Перевіряємо кампанію, доступи та ресурси Meta…");
        return this.#facebookBackend.preflightLeadCampaign(
            accountKey,
            options
        );
    }


    async createLeadCampaign({ accountKey, ...options } = {}, onProgress) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info(
            `Створюємо lead-кампанію в ${options.adAccountId}…`
        );
        return this.#facebookBackend.createLeadCampaign(
            accountKey,
            options,
            onProgress
        );
    }


    async deleteCampaignDraft({ accountKey, objects } = {}, onProgress) {
        await this.#assertActiveAccount(accountKey);
        this.logger.info("Видаляємо PAUSED-чернетку кампанії…");
        return this.#facebookBackend.deleteCampaignDraft(
            accountKey,
            objects,
            onProgress
        );
    }


    async getAdsPowerGroups() {
        return this.adsPowerGroupService.getGroups();
    }


    async refreshAdsPowerGroups() {
        this.logger.info("Отримуємо всі профілі через AdsPower Profile API V2…");
        const groups = await this.adsPowerGroupService.refreshGroups({
            onProfiles: (profiles) => this.#profileActivityStore.syncProfileGroups(profiles),
        });
        this.logger.info(`Оновлено груп AdsPower: ${groups.length}`);
        return groups;
    }


    async getAdsPowerGroupProfiles(groupId) {
        const normalizedGroupId = String(groupId ?? "").trim();
        if (!normalizedGroupId) {
            throw createGuiError(
                "Не вказано ID групи AdsPower",
                "GUI_VALIDATION_ERROR"
            );
        }
        if (!this.adsPower) {
            throw createGuiError(
                "AdsPower не підключено",
                "GUI_BACKEND_CONFIG_ERROR"
            );
        }

        const profiles = await this.adsPower.getProfilesByGroupId(
            normalizedGroupId
        );
        await this.#profileActivityStore.syncProfileGroups(profiles);
        return profiles.map((profile) => ({
            profileId: String(profile.profile_id ?? ""),
            profileNo: String(profile.profile_no ?? ""),
            name: String(profile.name ?? profile.username ?? ""),
            groupId: String(profile.group_id ?? normalizedGroupId),
            groupName: String(profile.group_name ?? ""),
            tags: Array.isArray(profile.profile_tags)
                ? profile.profile_tags.map((tag) => (
                    typeof tag === "string"
                        ? { id: "", name: tag }
                        : {
                            id: String(tag.id ?? tag.tag_id ?? ""),
                            name: String(tag.name ?? tag.tag_name ?? ""),
                            color: tag.color ?? null,
                        }
                )).filter((tag) => tag.name)
                : [],
        }));
    }


    async moveAdsPowerProfiles(profileIds, groupId) {
        const normalizedGroupId = String(groupId ?? "").trim();
        const ids = Array.isArray(profileIds)
            ? [...new Set(profileIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
            : [];
        if (!normalizedGroupId) {
            throw createGuiError(
                "Не вказано ID групи AdsPower",
                "GUI_VALIDATION_ERROR"
            );
        }
        if (ids.length === 0) {
            throw createGuiError(
                "Не вибрано профілі для переміщення",
                "GUI_VALIDATION_ERROR"
            );
        }
        if (!this.adsPower) {
            throw createGuiError(
                "AdsPower не підключено",
                "GUI_BACKEND_CONFIG_ERROR"
            );
        }

        await this.adsPower.moveProfilesToGroup(ids, normalizedGroupId);
        for (const id of ids) {
            await this.#profileActivityStore?.farm?.updateProfileById(id, {
                adsPowerGroupId: normalizedGroupId, adsPowerGroupName: "",
            });
        }
        return { moved: ids.length, groupId: normalizedGroupId };
    }


    async updateAdsPowerProfileName(profileId, name) {
        const normalizedProfileId = String(profileId ?? "").trim();
        const normalizedName = String(name ?? "").trim();
        if (!normalizedProfileId || !normalizedName) {
            throw createGuiError(
                "Не вказано профіль або його нову назву",
                "GUI_VALIDATION_ERROR"
            );
        }
        if (!this.adsPower) {
            throw createGuiError(
                "AdsPower не підключено",
                "GUI_BACKEND_CONFIG_ERROR"
            );
        }
        await this.adsPower.updateProfileName(normalizedProfileId, normalizedName);
        await this.#profileActivityStore?.farm?.updateProfileById(normalizedProfileId, { name: normalizedName });
        return { profileId: normalizedProfileId, name: normalizedName };
    }


    async runCommentAccountSetup({
        profileNos,
        geo,
        maleCount,
        femaleCount,
        namesGeo,
        companiesGeo,
        universitiesGeo,
        professionsGeo,
        photosDirectory,
        useApiRequests = false,
        creationType = useApiRequests ? "api" : "ui",
        actionDelaySeconds = 30,
        checkGender = true,
        profileNameNote = "",
        operations = {},
        concurrency = 5,
        workerProxies = null,
        onProxyUnavailable = null,
        browserMode = "visible",
        signal,
        onProgress,
    } = {}) {
        const numbers = [...new Set(
            (Array.isArray(profileNos) ? profileNos : [])
                .map((value) => String(value ?? "").trim())
                .filter(Boolean)
        )];
        if (numbers.length === 0) {
            throw createGuiError(
                "Не вибрано профілі AdsPower",
                "GUI_VALIDATION_ERROR"
            );
        }

        if (!["ui", "api", "autoupload"].includes(creationType)) throw createGuiError("Невідомий тип створення акаунта", "GUI_VALIDATION_ERROR");
        const delaySeconds = Number(actionDelaySeconds);
        if (creationType === "autoupload" && (!Number.isFinite(delaySeconds) || delaySeconds < 0 || delaySeconds > 86400)) {
            throw createGuiError("Вкажіть затримку від 0 до 86400 секунд", "GUI_VALIDATION_ERROR");
        }
        const provider = new CommentAccountProfileData();
        await onProgress?.({
            stage: "personas",
            message: "Готуємо дані профілів",
        });
        const generated = await provider.getCommentAccountProfiles({
            geo,
            maleCount,
            femaleCount,
            namesGeo,
            companiesGeo,
            universitiesGeo,
            professionsGeo,
        });
        const normalizedOperations = {
            changeName: operations.changeName !== false,
            changeAvatar: operations.changeAvatar !== false,
            changeCover: operations.changeCover !== false,
            deletePosts: operations.deletePosts !== false,
            publishPosts: operations.publishPosts !== false,
            fillAbout: operations.fillAbout !== false,
            deleteBio: operations.deleteBio !== false,
        };
        const personas = generated.profiles.map((profile) => ({
            gender: profile.gender,
            firstName: profile.firstName,
            lastName: profile.lastName,
            bio: normalizedOperations.deleteBio ? "" : profile.bio ?? "",
            education: profile.university,
            work: {
                company: profile.company,
                position: profile.profession,
            },
        }));
        const { report } = await runParallelCommentAccountSetupScenario({
            adsPower: this.adsPower,
            profileNos: numbers,
            personas,
            geo,
            photosDirectory,
            concurrency,
            workerProxies,
            onProxyUnavailable,
            browserMode,
            logger: this.logger,
            signal,
            onProgress,
            reportsDirectory: this.reportsDirectory,
            executeSetup: creationType === "autoupload"
                ? executeCommentAccountAutouploadSetupWithProfile
                : creationType === "api"
                ? executeCommentAccountApiSetupWithProfile
                : undefined,
            actionDelaySeconds: delaySeconds,
            profileNameNote,
            skipNameChange: !normalizedOperations.changeName,
            checkGender,
            skipAvatarChange: !normalizedOperations.changeAvatar,
            skipCoverChange: !normalizedOperations.changeCover,
            skipDeletePosts: !normalizedOperations.deletePosts,
            skipPublishPosts: !normalizedOperations.publishPosts,
            skipFillAbout: !normalizedOperations.fillAbout,
            skipBio: !normalizedOperations.deleteBio,
            profileActivityStore: this.#profileActivityStore,
            profileActivityType: creationType === "autoupload"
                ? profileActivityTypes.COMMENT_ACCOUNT_SETUP_AUTOUPLOAD
                : creationType === "api"
                ? profileActivityTypes.COMMENT_ACCOUNT_SETUP_API
                : profileActivityTypes.COMMENT_ACCOUNT_SETUP_UI,
        });
        return {
            reportPath: report.reportPath,
            fatalError: report.fatalError,
            ...(report.profiles.some(item => item.sessionStatus === "human_confirmation_required") ? {
                humanConfirmationRequired: report.profiles.filter(item => item.sessionStatus === "human_confirmation_required").length,
            } : {}),
            success: report.profiles.filter((item) => item.outcome === "success").length,
            completedWithError: report.profiles.filter((item) =>
                item.outcome === "completed_with_error"
            ).length,
            failed: report.profiles.filter((item) => item.outcome === "failed").length,
            skipped: report.profiles.filter((item) => item.outcome === "skipped").length,
        };
    }


    async runCommentReactions(options = {}) {
        return runCommentReactionsScenario({
            adsPower: this.adsPower,
            logger: this.logger,
            reportsDirectory: this.reportsDirectory,
            profileActivityStore: this.#profileActivityStore,
            ...options,
        });
    }


    async checkCommentAccounts(options = {}) {
        const report = await runCommentAccountHealthScenario({
            adsPower: this.adsPower,
            reportsDirectory: this.reportsDirectory,
            ...options,
        });
        for (const profile of report.profiles) {
            if (profile.outcome === "banned") await this.#profileActivityStore?.markBanned?.(profile.profileNo);
            await this.#profileActivityStore?.farm?.updateProfile(profile.profileNo, {
                state: profile.outcome, checkedAt: profile.checkedAt ?? new Date().toISOString(),
            });
        }
        return report;
    }


    async publishCreativePost({
        accountKey,
        pageId,
        geo,
        creativeGeo = geo,
        creativeName,
        siteUrl,
        manualCreativeText = "",
        useCreativeFont = false,
        creativeFont = "blurry",
        imagePath = "",
        imagePaths = [],
    } = {}, onProgress) {
        const progress = async (payload) => {
            if (typeof onProgress === "function") await onProgress(payload);
        };
        await this.#assertActiveAccount(accountKey);
        const total = imagePath ? 4 : 3;
        await progress({ stage: "creative", completed: 0, total, message: "Готуємо креатив" });
        const customText = String(manualCreativeText ?? "").trim();
        let message;
        if (customText) {
            this.logger.info("Готуємо текст креативу, введений вручну…");
            message = customText;
        } else {
            this.logger.info(
                `Отримуємо або генеруємо креатив ${creativeGeo} ${creativeName}; це може тривати декілька хвилин…`
            );
            const preparedCreative = await this.#facebookBackend.prepareCreative({
                geo: creativeGeo,
                creativeName,
                siteUrl,
            });
            message = preparedCreative.creative;
        }
        if (useCreativeFont) message = applyCreativeFont(message, creativeFont);

        this.logger.info("Надсилаємо пост у Facebook…");
        const post = await this.#facebookBackend.publishPost({
            accountKey,
            pageId,
            message,
            imagePath,
            imagePaths,
        }, progress);
        await progress({ stage: "verification", completed: total, total, message: "Пост опубліковано та перевірено" });
        this.logger.info(`Пост підтверджено: ${post.postId}`);
        return post;
    }


    async prepareCreative(options) {
        return this.#facebookBackend.prepareCreative(options);
    }

    async prepareCreativeTest(options) {
        return prepareCreativeTest(options, input => this.prepareCreative(input));
    }


    async publishPreparedPost({ accountKey, pageId, message, imagePath = "", imagePaths = [] }, onProgress) {
        await this.#assertActiveAccount(accountKey);
        return this.#facebookBackend.publishPost({ accountKey, pageId, message, imagePath, imagePaths }, onProgress);
    }


    async runParallelComments({
        groupIds, comments, geo, creativeName, postUrl, postId = null, authorPageUrl = null,
        browserMode = "visible", disableImages = false,
        concurrency = 5, workerProxies = null, onProxyUnavailable = null,
        signal, onProgress,
    }) {
        return this.#runParallelCommentingScenario({
            adsPower: this.adsPower, groupIds, comments, geo, creativeName, postUrl, postId, authorPageUrl,
            browserMode, disableImages, concurrency, workerProxies, onProxyUnavailable,
            signal, onProgress,
            logger: this.logger,
            reportsDirectory: this.reportsDirectory,
            profileActivityStore: this.#profileActivityStore,
        });
    }


    async prepareCommentingComments(options = {}) {
        if (!this.#creativeManager) this.#creativeManager = this.#creativeManagerFactory();
        const creativeGeo = options.creativeGeo || options.geo;
        const creative = await this.#creativeManager.getCreative(creativeGeo, options.creativeName);
        return prepareCommentsForCampaign({
            creative,
            siteUrl: options.siteUrl ?? "",
            flattenReplies: options.commentTarget === "ad",
        });
    }


    async runParallelCommentingCampaign(options = {}) {
        const creativeGeo = options.creativeGeo || options.geo;
        const comments = await this.prepareCommentingComments(options);
        const response = await this.runParallelComments({ ...options, geo: creativeGeo, comments });
        const report = response.report;
        return this.#summarizeCommentingReport(report);
    }


    async runSelectedProfilesCommenting(options = {}) {
        const manualMode = options.manualMode === true;
        const creativeGeo = options.creativeGeo || options.language || options.geo;
        let comments;
        if (!manualMode) {
            if (!this.#creativeManager) this.#creativeManager = this.#creativeManagerFactory();
            const creative = await this.#creativeManager.getCreative(creativeGeo, options.creativeName);
            comments = prepareCommentsForCampaign({ creative, siteUrl: options.siteUrl ?? "" });
        }
        try {
            const { report } = await runSelectedProfilesCommentingScenario({
                ...options,
                manualMode,
                geo: creativeGeo,
                comments,
                adsPower: this.adsPower,
                logger: this.logger,
                reportsDirectory: this.reportsDirectory,
                profileActivityStore: this.#profileActivityStore,
            });
            return this.#summarizeCommentingReport(report);
        } catch (error) {
            if (error.report) error.reportDetails = this.#summarizeCommentingReport(error.report).reportDetails;
            throw error;
        }
    }


    #summarizeCommentingReport(report) {
        const excludedProfiles = report.excludedProfiles ?? [];
        return {
            reportPath: report.reportPath,
            published: report.published.length,
            skipped: report.skipped.length,
            failedComments: report.failedComments.length,
            failedProfiles: report.failedProfiles.length,
            excludedProfiles: excludedProfiles.length,
            fatalError: report.fatalError,
            browserMode: report.browserMode,
            disableImages: report.disableImages,
            reportDetails: {
                inputSummary: { groupIds: report.groupIds, profileNos: report.profileNos, geo: report.geo, creativeName: report.creativeName, postUrl: report.postUrl, postId: report.postId, browserMode: report.browserMode, disableImages: report.disableImages },
                resultSummary: { published: report.published, skipped: report.skipped, failedComments: report.failedComments, failedProfiles: report.failedProfiles, excludedProfiles, uncertain: report.interrupted ? report.failedComments : [] },
                counters: { published: report.published.length, skipped: report.skipped.length, failedComments: report.failedComments.length, failedProfiles: report.failedProfiles.length, excludedProfiles: excludedProfiles.length },
                warnings: report.cleanupWarnings,
                artifacts: report.reportPath ? [{ path: report.reportPath, kind: "markdown" }] : [],
            },
        };
    }


    async runCommentingCampaign(options = {}) {
        return this.#runCommentingCampaign(options);
    }


    async #runCommentingCampaign({
        groupIds,
        geo,
        creativeName,
        siteUrl = "",
        postUrl,
        browserMode = "visible",
        disableImages = false,
        signal,
        onProgress,
    }) {
        const progress = async (payload) => {
            if (typeof onProgress === "function") await onProgress(payload);
        };
        const assertNotAborted = () => {
            if (!signal?.aborted) return;
            throw Object.assign(new Error("Задачу коментування перервано"), {
                name: "AbortError",
                code: "COMMENTING_ABORTED",
            });
        };
        if (!this.#creativeManager) {
            this.#creativeManager = this.#creativeManagerFactory();
        }

        assertNotAborted();
        await progress({ stage: "creative", message: "Готуємо коментарі" });
        this.logger.info(
            `Отримуємо або генеруємо коментарі ${geo} ${creativeName}; це може тривати декілька хвилин…`
        );
        const creative = await this.#creativeManager.getCreative(
            geo,
            creativeName
        );
        const comments = prepareCommentsForCampaign({
            creative,
            siteUrl,
        });
        assertNotAborted();
        const result = await this.#runCommentingScenario({
            adsPower: this.adsPower,
            groupIds,
            comments,
            geo,
            creativeName,
            postUrl,
            browserMode,
            disableImages,
            reportsDirectory: this.reportsDirectory,
            logger: this.logger,
            signal,
            onProgress: progress,
        });

        const summary = {
            reportPath: result.report.reportPath,
            published: result.report.published.length,
            skipped: result.report.skipped.length,
            failedComments: result.report.failedComments.length,
            failedProfiles: result.report.failedProfiles.length,
            fatalError: result.report.fatalError,
            browserMode: result.report.browserMode,
            disableImages: result.report.disableImages,
            reportDetails: {
                inputSummary: {
                    groupIds: result.report.groupIds,
                    geo: result.report.geo,
                    creativeName: result.report.creativeName,
                    postUrl: result.report.postUrl,
                    browserMode: result.report.browserMode,
                    disableImages: result.report.disableImages,
                },
                resultSummary: {
                    published: result.report.published,
                    skipped: result.report.skipped,
                    failedComments: result.report.failedComments,
                    failedProfiles: result.report.failedProfiles,
                    excludedProfiles: result.report.excludedProfiles,
                    cleanupWarnings: result.report.cleanupWarnings,
                    fatalError: result.report.fatalError,
                },
                counters: {
                    published: result.report.published.length,
                    skipped: result.report.skipped.length,
                    failedComments: result.report.failedComments.length,
                    failedProfiles: result.report.failedProfiles.length,
                },
                warnings: result.report.cleanupWarnings,
                errors: result.report.fatalError ? [{ message: result.report.fatalError }] : [],
                artifacts: result.report.reportPath ? [{ path: result.report.reportPath, kind: "markdown" }] : [],
            },
        };
        this.logger.info(
            `Кампанію завершено: успішно ${summary.published}, помилок ${summary.failedComments}`
        );
        return summary;
    }
}
