import axios from "axios";
import { getLogger } from "../services/logging/runtimeLogger.js";


class AdsPower {
    constructor() {
        this.apiUrl = process.env.ADSPOWER_API_URL;
        this.apiKey = process.env.ADSPOWER_API_KEY;

        this.headers = {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
        };

        // Мінімальна пауза між запитами AdsPower
        this.requestDelay = 1100;

        // Час запуску останнього запиту
        this.lastRequestTime = 0;

        // Спільна черга всіх запитів
        this.requestQueue = Promise.resolve();
    }


    // Проста пауза
    async wait(milliseconds) {
        return new Promise((resolve) => {
            setTimeout(resolve, milliseconds);
        });
    }


    // Усі запити до AdsPower проходять через цей метод
    async request(method, url, data = null, params = null, options = {}) {
        const sendRequest = async () => {
            options.signal?.throwIfAborted();
            const startedAt = Date.now();
            const logger = getLogger("adspower");
            const timePassed =
                Date.now() - this.lastRequestTime;

            const timeToWait = Math.max(
                0,
                this.requestDelay - timePassed
            );

            if (timeToWait > 0) {
                await this.wait(timeToWait);
            }
            options.signal?.throwIfAborted();

            // Запам'ятовуємо час запуску запиту
            this.lastRequestTime = Date.now();

            const endpoint = (() => {
                try { return new URL(url).pathname; } catch { return "unknown"; }
            })();
            logger.debug("adspower.request", "Надсилаємо запит до AdsPower", { method, endpoint });
            try {
                const response = await axios({
                    method,
                    url,
                    // GET/HEAD не повинні містити тіло: JSON null спричиняє HTTP 400 у Local API.
                    ...(["get", "head"].includes(String(method).toLowerCase()) ? {} : { data }),
                    params,
                    headers: this.headers,
                    timeout: options.timeout ?? 60000,
                    signal: options.signal,
                });
                logger.debug("adspower.response", "AdsPower відповів", {
                    method,
                    endpoint,
                    durationMs: Date.now() - startedAt,
                    status: response.status,
                    code: response.data?.code,
                });
                return response;
            } catch (error) {
                logger.error("adspower.request.failed", "Запит до AdsPower завершився помилкою", {
                    method,
                    endpoint,
                    durationMs: Date.now() - startedAt,
                    error,
                });
                throw error;
            }
        };


        /*
            Додаємо запит у спільну чергу.

            Навіть якщо кілька функцій викличуть AdsPower
            одночасно, запити виконаються по черзі.
        */
        const currentRequest = this.requestQueue.then(
            sendRequest,
            sendRequest
        );

        /*
            Помилка одного запиту не повинна
            зупиняти всю наступну чергу.
        */
        this.requestQueue = currentRequest.catch(() => {});

        return currentRequest;
    }


    // Відкриває профіль за його номером із параметрами конкретного сценарію
    async openProfile(profileNo, options = null) {
        const url =
            `${this.apiUrl}/api/v2/browser-profile/start`;

        const launchOptions = options && typeof options === "object"
            ? options
            : {};
        const launchArgs = Array.isArray(launchOptions.launchArgs)
            ? launchOptions.launchArgs
                .map((argument) => String(argument ?? "").trim())
                .filter(Boolean)
            : [];

        const data = {
            profile_no: String(profileNo),
            last_opened_tabs: launchOptions.restoreLastOpenedTabs === true ? "1" : "0",
            proxy_detection: launchOptions.proxyDetection === false ? "0" : "1",
        };

        if (options && typeof options === "object") {
            data.headless = launchOptions.browserMode === "headless" ? "1" : "0";
        }

        if (launchOptions.disableImages === true
            && !launchArgs.includes("--blink-settings=imagesEnabled=false")) {
            launchArgs.push("--blink-settings=imagesEnabled=false");
        }
        if (launchArgs.length > 0) {
            data.launch_args = launchArgs;
        }

        try {
            const response = await this.request(
                "post",
                url,
                data,
                null,
                { signal: launchOptions.signal }
            );

            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result.data;

        } catch (error) {
            const message =
                error.response?.data?.msg ||
                error.message ||
                "Невідома помилка";

            throw new Error(
                `Не вдалося відкрити профіль ${profileNo}: ${message}`
            );
        }
    }


    // Отримує інформацію про відкриття профілю на всіх пристроях
    async getCloudProfileStatus(profileIds) {
        const url =
            `${this.apiUrl}/api/v1/browser/cloud-active`;

        try {
            const normalizedProfileIds = (Array.isArray(profileIds)
                ? profileIds
                : [profileIds]
            ).map((profileId) => String(profileId ?? "").trim())
                .filter(Boolean);
            if (normalizedProfileIds.length === 0) {
                throw new Error(
                    "Не вказано profile_id"
                );
            }

            const response = await this.request(
                "post",
                url,
                {
                    user_ids: normalizedProfileIds.join(","),
                }
            );

            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            if (!Array.isArray(result.data)) {
                throw new Error(
                    "AdsPower повернув некоректний статус профілю"
                );
            }

            return result.data;

        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";

            throw new Error(
                `Не вдалося перевірити хмарний статус AdsPower-профілів: ${message}`
            );
        }
    }


    // Закриває профіль за його номером
    async closeProfile(profileNo, options = {}) {
        const url =
            `${this.apiUrl}/api/v2/browser-profile/stop`;

        const data = {
            profile_no: String(profileNo),
        };

        try {
            const response = await this.request(
                "post",
                url,
                data,
                null,
                options
            );

            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result;

        } catch (error) {
            const message =
                error.response?.data?.msg ||
                error.message ||
                "Невідома помилка";

            throw new Error(
                `Не вдалося закрити профіль ${profileNo}: ${message}`
            );
        }
    }


    // Отримує інформацію про профіль за його номером
    async getProfileByNo(profileNo) {
        const url =
            `${this.apiUrl}/api/v2/browser-profile/list`;

        const data = {
            profile_no: [String(profileNo)],
            page: "1",
            limit: "1",
        };

        try {
            const response = await this.request(
                "post",
                url,
                data
            );

            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            const profile = result.data?.list?.[0];

            if (!profile) {
                throw new Error(
                    `Профіль із номером ${profileNo} не знайдений`
                );
            }

            return profile;

        } catch (error) {
            const message =
                error.response?.data?.msg ||
                error.message ||
                "Невідома помилка";

            throw new Error(
                `Не вдалося отримати профіль ${profileNo}: ${message}`
            );
        }
    }

    // Читає актуальні дані профілю за внутрішнім ідентифікатором.
    async getProfileById(profileId) {
        const response = await this.request("post", `${this.apiUrl}/api/v2/browser-profile/list`, {
            profile_id: [String(profileId)], page: "1", limit: "1",
        });
        if (response.data?.code !== 0) throw new Error("AdsPower не зміг прочитати профіль");
        const profile = response.data?.data?.list?.[0];
        if (!profile || String(profile.profile_id) !== String(profileId)) {
            throw new Error("AdsPower не повернув потрібний профіль");
        }
        return profile;
    }

    // Читає збережені cookies без запуску браузера.
    async getProfileCookies(profileId) {
        if (!String(profileId ?? "").trim()) throw new Error("Не вказано profile_id");
        try {
            const response = await this.request("get", `${this.apiUrl}/api/v2/browser-profile/cookies`, null, {
                profile_id: String(profileId),
            });
            if (response.data?.code !== 0) throw new Error();
            const value = response.data.data?.cookies;
            const cookies = typeof value === "string" ? JSON.parse(value) : value;
            if (!Array.isArray(cookies)) throw new Error();
            return cookies;
        } catch (error) {
            const httpStatus = error.response?.status ?? null;
            throw Object.assign(new Error(httpStatus
                ? `Не вдалося отримати cookies AdsPower: HTTP ${httpStatus}`
                : "Не вдалося отримати cookies AdsPower: помилка з’єднання або непідтримуваний формат відповіді"), {
                code: "ADSPOWER_COOKIES_FAILED", httpStatus, safeAdsPowerMessage: true,
            });
        }
    }

    // Читає UA конкретного профілю; не підставляє випадковий браузерний UA.
    async getProfileUserAgent(profileId) {
        if (!String(profileId ?? "").trim()) throw new Error("Не вказано profile_id");
        try {
            const response = await this.request("post", `${this.apiUrl}/api/v2/browser-profile/ua`, {
                profile_id: [String(profileId)],
            });
            if (response.data?.code !== 0) throw new Error();
            const data = response.data.data;
            const list = Array.isArray(data) ? data : data?.list;
            const item = Array.isArray(list)
                ? list.find((entry) => String(entry.profile_id) === String(profileId))
                : data?.[String(profileId)] ?? (String(data?.profile_id) === String(profileId) ? data : null);
            const ua = typeof item === "string" ? item : item?.ua ?? item?.user_agent;
            if (typeof ua !== "string" || !ua.trim() || /[\r\n]/.test(ua)) throw new Error();
            return ua.trim();
        } catch {
            throw new Error("Не вдалося отримати User-Agent профілю AdsPower. Перевірте актуальність патча та формат відповіді UA API");
        }
    }

    // Оновлює лише платформи, основні облікові поля та нотатки.
    async updateProfileCredentials(profileId, changes) {
        if (!profileId) throw new Error("Не вказано profile_id");
        const allowed = ["platform_account", "username", "password", "fakey", "remark"];
        if (!changes || Object.keys(changes).some((key) => !allowed.includes(key))) {
            throw new Error("Непідтримувані поля облікових даних");
        }
        try {
            const response = await this.request("post", `${this.apiUrl}/api/v2/browser-profile/update`, {
                ...changes, profile_id: String(profileId),
            });
            if (response.data?.code !== 0) throw new Error("UPDATE_FAILED");
            return true;
        } catch {
            // Повідомлення API може містити відправлені секретні значення.
            throw new Error("Не вдалося зберегти облікові дані в AdsPower");
        }
    }

    async getProxyById(proxyId) {
        const response = await this.request(
            "post",
            `${this.apiUrl}/api/v2/proxy-list/list`,
            { proxy_id: [String(proxyId)], page: "1", limit: "1" }
        );
        if (response.data?.code !== 0) {
            throw new Error(response.data?.msg || "Не вдалося отримати проксі AdsPower");
        }
        const proxy = response.data?.data?.list?.find((item) => String(item.proxy_id) === String(proxyId));
        if (!proxy) throw new Error(`Проксі AdsPower ${proxyId} не знайдено`);
        return proxy;
    }


    // Отримує список груп AdsPower
    // Отримує профілі за їхніми номерами одним запитом Profile API V2
    async getProfilesByNo(profileNos) {
        const normalizedProfileNos = [...new Set((Array.isArray(profileNos)
            ? profileNos
            : [profileNos]
        ).map((profileNo) => String(profileNo ?? "").trim()).filter(Boolean))];
        if (normalizedProfileNos.length === 0) return [];

        const response = await this.request(
            "post",
            `${this.apiUrl}/api/v2/browser-profile/list`,
            {
                profile_no: normalizedProfileNos,
                page: "1",
                limit: String(normalizedProfileNos.length),
            }
        );
        const result = response.data;
        if (result.code !== 0) {
            throw new Error(result.msg || "Не вдалося отримати профілі AdsPower");
        }
        return Array.isArray(result.data?.list) ? result.data.list : [];
    }


    async getGroups() {
        const limit = 2000;
        const groups = new Map();
        let page = 1;

        try {
            while (true) {
                const url = `${this.apiUrl}/api/v1/group/list`;
                const response = await this.request(
                    "get",
                    url,
                    null,
                    {
                        page,
                        page_size: limit,
                    }
                );
                const result = response.data;

                if (result.code !== 0) {
                    throw new Error(
                        `AdsPower code=${result.code}, msg=${result.msg}`
                    );
                }

                const currentGroups = result.data?.list;

                if (!Array.isArray(currentGroups)) {
                    throw new Error(
                        "AdsPower повернув некоректний список груп"
                    );
                }

                if (result.data.page != null && Number(result.data.page) !== page) {
                    throw new Error("AdsPower повернув іншу сторінку груп");
                }
                const previousCount = groups.size;
                for (const group of currentGroups) {
                    const id = String(group?.group_id ?? "").trim();
                    if (!id || typeof group.group_name !== "string") {
                        throw new Error("AdsPower повернув групу в некоректному форматі");
                    }
                    groups.set(id, group);
                }
                const returnedLimit = Number(result.data.page_size);
                const effectiveLimit = returnedLimit > 0 ? Math.min(returnedLimit, limit) : limit;
                if (currentGroups.length < effectiveLimit) {
                    break;
                }
                if (groups.size === previousCount) throw new Error("AdsPower повторив сторінку груп");

                page += 1;
            }

            return [...groups.values()];
        } catch (error) {
            const status = error.response?.status;
            const responseData = error.response?.data;
            const message =
                responseData?.msg
                || error.message
                || "Невідома помилка";
            const details = [
                status ? `HTTP ${status}` : null,
                responseData?.code !== undefined
                    ? `AdsPower code=${responseData.code}`
                    : null,
                message,
            ].filter(Boolean).join(", ");

            const wrappedError = new Error(
                `Не вдалося отримати список груп AdsPower: ${details}`
            );
            wrappedError.status = status;

            throw wrappedError;
        }
    }


    async getProfiles() {
        return this.getProfilesPageByPage();
    }


    // Отримує всі профілі вказаної групи AdsPower
    async getProfilesByGroupId(groupId) {
        const normalizedGroupId = String(groupId ?? "").trim();

        if (!normalizedGroupId) {
            throw new Error("Не вказано ID групи AdsPower");
        }

        return this.getProfilesPageByPage(normalizedGroupId);
    }


    // Централізовано отримує профілі через Profile API V2 із пагінацією
    async getProfilesPageByPage(groupId = null) {
        const limit = 100;
        const profiles = [];
        let page = 1;

        try {
            while (true) {
                const url =
                    `${this.apiUrl}/api/v2/browser-profile/list`;
                const data = {
                    sort_type: "profile_no",
                    sort_order: "asc",
                    page: String(page),
                    limit: String(limit),
                };

                if (groupId !== null) {
                    data.group_id = groupId;
                }

                const response = await this.request("post", url, data);
                const result = response.data;

                if (result.code !== 0) {
                    throw new Error(result.msg);
                }

                const currentProfiles = result.data?.list;

                if (!Array.isArray(currentProfiles)) {
                    throw new Error(
                        "AdsPower повернув некоректний список профілів"
                    );
                }

                profiles.push(...currentProfiles);

                if (currentProfiles.length < limit) {
                    break;
                }

                page += 1;
            }

            return profiles;
        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";
            const scope = groupId === null
                ? "всі профілі AdsPower"
                : `профілі групи ${groupId}`;

            throw new Error(
                `Не вдалося отримати ${scope}: ${message}`
            );
        }
    }


    // Отримує список тегів AdsPower
    async listBrowserTags() {
        const limit = 100;
        const tags = [];
        let page = 1;

        try {
            while (true) {
                const url = `${this.apiUrl}/api/v2/browser-tags/list`;
                const response = await this.request(
                    "post",
                    url,
                    {
                        page,
                        page_size: limit,
                    }
                );
                const result = response.data;

                if (result.code !== 0) {
                    throw new Error(result.msg);
                }

                const currentTags = result.data?.list;

                if (!Array.isArray(currentTags)) {
                    throw new Error(
                        "AdsPower повернув некоректний список тегів"
                    );
                }

                tags.push(...currentTags);

                if (currentTags.length < limit) {
                    break;
                }

                page += 1;
            }

            return tags;
        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";

            throw new Error(
                `Не вдалося отримати список тегів AdsPower: ${message}`
            );
        }
    }


    // Додає або замінює теги профілю
    async updateProfileTags(
        profileId,
        tagIds,
        updateType = "2"
    ) {
        const url =
            `${this.apiUrl}/api/v2/browser-profile/update`;

        const data = {
            profile_id: String(profileId),
            profile_tag_ids: tagIds.map(String),

            /*
                "1" — замінити всі теги
                "2" — додати до існуючих
            */
            tags_update_type: String(updateType),
        };

        try {
            const response = await this.request(
                "post",
                url,
                data
            );

            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result.data ?? result;

        } catch (error) {
            const message =
                error.response?.data?.msg ||
                error.message ||
                "Невідома помилка";

            throw new Error(
                `Не вдалося оновити теги профілю ${profileId}: ${message}`
            );
        }
    }


    // Видаляє профіль через спільну чергу AdsPower.
    async deleteProfile(profileId) {
        const id = String(profileId ?? "").trim();
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error("Некоректний ID профілю AdsPower");
        try {
            const { data } = await this.request("post", `${this.apiUrl}/api/v1/user/delete`, { user_ids: [id] });
            if (data.code !== 0) throw new Error(data.msg || "AdsPower не підтвердив видалення");
            return data.data ?? {};
        } catch (error) {
            throw new Error(`Не вдалося видалити профіль AdsPower: ${error.response?.data?.msg || error.message}`);
        }
    }

    // Оновлює відображувану назву AdsPower-профілю
    async updateProfileName(profileId, name) {
        const normalizedProfileId = String(profileId ?? "").trim();
        const normalizedName = String(name ?? "").trim();

        if (!normalizedProfileId) {
            throw new Error("Не вказано profile_id AdsPower-профілю");
        }

        if (!normalizedName) {
            throw new Error("Назва AdsPower-профілю не може бути порожньою");
        }

        if (normalizedName.length > 100) {
            throw new Error(
                "Назва AdsPower-профілю не може перевищувати 100 символів"
            );
        }

        const url =
            `${this.apiUrl}/api/v2/browser-profile/update`;

        try {
            const response = await this.request(
                "post",
                url,
                {
                    profile_id: normalizedProfileId,
                    name: normalizedName,
                }
            );
            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result.data ?? result;
        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";

            throw new Error(
                `Не вдалося оновити назву AdsPower-профілю ${normalizedProfileId}: ${message}`
            );
        }
    }


    // Переміщує профіль в іншу групу AdsPower
    async updateProfileGroup(profileId, groupId) {
        return this.moveProfilesToGroup([profileId], groupId);
    }


    // Переміщує вибрані профілі одним запитом до AdsPower
    async moveProfilesToGroup(profileIds, groupId) {
        const ids = Array.isArray(profileIds)
            ? [...new Set(profileIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
            : [];
        const normalizedGroupId = String(groupId ?? "").trim();

        if (ids.length === 0) {
            throw new Error("Не вибрано профілі для переміщення");
        }

        if (!normalizedGroupId) {
            throw new Error("Не вказано ID групи AdsPower");
        }

        const url = `${this.apiUrl}/api/v1/user/regroup`;

        try {
            const response = await this.request(
                "post",
                url,
                {
                    user_ids: ids,
                    group_id: normalizedGroupId,
                }
            );
            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result.data ?? result;
        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";

            throw new Error(
                `Не вдалося перемістити профілі у групу ${normalizedGroupId}: ${message}`
            );
        }
    }


    // Ставить проксі на AdsPower-профіль
    async updateProfileProxy(profileId, userProxyConfig) {
        const normalizedProfileId = String(profileId ?? "").trim();

        if (!normalizedProfileId) {
            throw new Error("Не вказано profile_id AdsPower-профілю");
        }

        if (!userProxyConfig || typeof userProxyConfig !== "object") {
            throw new Error("Не передано налаштування проксі AdsPower-профілю");
        }

        const url =
            `${this.apiUrl}/api/v2/browser-profile/update`;

        try {
            const response = await this.request(
                "post",
                url,
                {
                    profile_id: normalizedProfileId,
                    user_proxy_config: userProxyConfig,
                }
            );
            const result = response.data;

            if (result.code !== 0) {
                throw new Error(result.msg);
            }

            return result.data ?? result;
        } catch (error) {
            const message =
                error.response?.data?.msg
                || error.message
                || "Невідома помилка";

            throw new Error(
                `Не вдалося оновити проксі AdsPower-профілю ${normalizedProfileId}: ${message}`
            );
        }
    }
}


export default AdsPower;
