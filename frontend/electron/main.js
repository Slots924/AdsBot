import { app, BrowserWindow, clipboard, dialog, ipcMain, net, protocol, safeStorage, shell } from "electron";
import { config as loadEnv } from "dotenv";
import path from "node:path";
import { pathToFileURL } from "node:url";

import CreativeManager
    from "../../services/creatives/CreativeManager.js";
import AdsBotGuiService
    from "../../services/gui/AdsBotGuiService.js";
import AppStateStore from "../../services/gui/AppStateStore.js";
import AdAccountPreferencesStore
    from "../../services/gui/AdAccountPreferencesStore.js";
import PagePreferencesStore from "../../services/gui/PagePreferencesStore.js";
import RemoteDataCacheStore from "../../services/gui/RemoteDataCacheStore.js";
import CreativeLaunchJournal from "../../services/workflows/CreativeLaunchJournal.js";
import PageRebuildJournal from "../../services/workflows/PageRebuildJournal.js";
import CampaignTemplateManager
    from "../../services/templates/CampaignTemplateManager.js";
import CountryCatalog from "../../services/templates/CountryCatalog.js";
import LanguageCatalog from "../../services/templates/LanguageCatalog.js";
import CampaignCreationJournal
    from "../../services/campaigns/CampaignCreationJournal.js";
import BackgroundTaskJournal
    from "../../services/tasks/BackgroundTaskJournal.js";
import BackgroundTaskManager
    from "../../services/tasks/BackgroundTaskManager.js";
import AppLogger from "../../services/logging/AppLogger.js";
import TaskReportManager from "../../services/reports/TaskReportManager.js";
import SpendStore from "../../services/spend/SpendStore.js";
import SpendService from "../../services/spend/SpendService.js";
import SpendTaskCoordinator from "../../services/spend/SpendTaskCoordinator.js";
import SpendScheduler from "../../services/spend/SpendScheduler.js";
import { defaultProfileActivityStore } from "../../services/profile/ProfileActivityStore.js";
import { configureRuntimeLogger } from "../../services/logging/runtimeLogger.js";
import FacebookAccountManager
    from "../../facebook/accounts/FacebookAccountManager.js";
import ProxyManager from "../../services/proxy/ProxyManager.js";
import KeitaroGuiService from "../../services/keitaro/KeitaroGuiService.js";
import KeitaroCampaignSettingsManager from "../../services/keitaro/KeitaroCampaignSettingsManager.js";
import KeitaroStreamTemplateManager from "../../services/keitaro/KeitaroStreamTemplateManager.js";
import CreditCardStore from "../../services/personalAccounts/CreditCardStore.js";
import PersonalAccountSessionManager
    from "../../services/personalAccounts/PersonalAccountSessionManager.js";
import SmsPoolPhoneVerificationManager
    from "../../services/personalAccounts/SmsPoolPhoneVerificationManager.js";
import SmsPool from "../../classes/SmsPool.js";
import CRM from "../../classes/CRM.js";
import MyrahaMonster from "../../classes/MyrahaMonster.js";
import { appPaths } from "./paths.js";
import registerIpcHandlers from "./registerIpcHandlers.js";
import createSecretStorage from "./secretStorage.js";
import AutouploadSessionStore from "../../services/autoupload/AutouploadSessionStore.js";


loadEnv({ path: appPaths.env });

protocol.registerSchemesAsPrivileged([{
    scheme: "adsbot-cache",
    privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
    },
}]);

const isDevelopment = process.argv.includes("--dev");
let mainWindow = null;
let guiService = null;
let templateManager = null;
let appStateStore = null;
let adAccountPreferencesStore = null;
let pagePreferencesStore = null;
let remoteDataCacheStore = null;
let creativeLaunchJournal = null;
let countryCatalog = null;
let languageCatalog = null;
let campaignCreationJournal = null;
let facebookAccountManager = null;
let bmAccountManager = null;
let systemUserManager = null;
let backgroundTaskManager = null;
let appLogger = null;
let taskReportManager = null;
let spendStore = null;
let spendScheduler = null;
let personalAccountSessionManager = null;
let businessManagerSessionManager = null;
let smsPoolPhoneVerificationManager = null;
let closeApproved = false;
let closePromptOpen = false;
let cacheProtocolReady = false;


function sendRendererEvent(channel, payload) {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
    }
}


async function createWindow() {
    if (!cacheProtocolReady) protocol.handle("adsbot-cache", async (request) => {
        try {
            const requested = new URL(request.url);
            const filename = decodeURIComponent(requested.pathname).replace(/^\//, "");
            if (
                requested.hostname !== "image"
                || !/^[a-f0-9]{64}\.(?:jpg|png|webp)$/.test(filename)
                || path.basename(filename) !== filename
            ) {
                return new Response("Not found", { status: 404 });
            }
            const imagesRoot = path.resolve(appPaths.remoteImages);
            const imagePath = path.resolve(imagesRoot, filename);
            if (path.dirname(imagePath) !== imagesRoot) {
                return new Response("Not found", { status: 404 });
            }
            return await net.fetch(pathToFileURL(imagePath).toString());
        } catch {
            return new Response("Not found", { status: 404 });
        }
    });
    cacheProtocolReady = true;

    mainWindow = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 1080,
        minHeight: 700,
        backgroundColor: "#090b12",
        title: "AdsBot Control Center",
        show: false,
        webPreferences: {
            preload: appPaths.preload,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });

    mainWindow.once("ready-to-show", () => mainWindow.show());
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.webContents.on("will-navigate", (event, url) => {
        const allowed = isDevelopment
            && url.startsWith("http://127.0.0.1:5173");

        if (!allowed) {
            event.preventDefault();
        }
    });
    mainWindow.webContents.on("render-process-gone", (_event, details) => {
        appLogger?.error("renderer.gone", "Renderer-process завершився", details);
    });

    appStateStore = new AppStateStore({ stateFile: appPaths.appState });
    const restoredState = await appStateStore.load();
    appLogger = new AppLogger({
        logsDirectory: appPaths.logs,
        level: restoredState.logLevel,
    });
    appLogger.subscribe((event) => {
        if (event.userVisible !== false) sendRendererEvent("log:event", event);
    });
    await appLogger.initialize();
    configureRuntimeLogger(appLogger);
    appLogger.installConsoleBridge("legacy");
    taskReportManager = new TaskReportManager({
        reportsDirectory: appPaths.taskReports,
    });
    await taskReportManager.recoverInterrupted();

    const createCreativeManager = () => new CreativeManager({
        countriesFile: appPaths.countries,
        creativesDirectory: appPaths.creatives,
        systemPromptFile: appPaths.prompt,
    });

    facebookAccountManager = new FacebookAccountManager({
        accountsFile: appPaths.accounts,
    });
    await facebookAccountManager.migrateLegacyAccountKeys();
    bmAccountManager = new FacebookAccountManager({ accountsFile: appPaths.businessManagers, kind: "bm" });
    systemUserManager = new FacebookAccountManager({ accountsFile: appPaths.systemUsers, kind: "system" });
    const secretStorage = createSecretStorage(safeStorage);
    const crm = new CRM({ settingsFile: appPaths.crmSettings, ...secretStorage });
    const myrahaMonster = new MyrahaMonster({ settingsFile: appPaths.myrahaMonsterSettings, cacheFile: appPaths.myrahaMonsterCache, ...secretStorage });
    const autouploadSessionStore = new AutouploadSessionStore({ directory: appPaths.autouploadSessions, ...secretStorage });
    const creditCardStore = new CreditCardStore({
        cardsFile: appPaths.creditCards,
        ...secretStorage,
    });
    const proxyManager = new ProxyManager({
        proxiesFile: appPaths.proxies,
    });
    guiService = await AdsBotGuiService.create({
        facebookBackendOptions: {
            facebookApiClientsOptions: {
                accountsFilePath: appPaths.accounts,
                bmFilePath: appPaths.businessManagers,
                proxiesFilePath: appPaths.proxies,
                accountManagers: { api: facebookAccountManager, bm: bmAccountManager, system: systemUserManager },
            },
            creativeManagerFactory: createCreativeManager,
            pageRebuildJournal: new PageRebuildJournal({
                jobsFile: appPaths.pageRebuildJobs,
            }),
        },
        groupsFile: appPaths.groups,
        reportsDirectory: appPaths.reports,
        creativeManagerFactory: createCreativeManager,
        logger: appLogger.child("gui"),
        profileActivityStore: defaultProfileActivityStore,
    });
    personalAccountSessionManager = new PersonalAccountSessionManager({
        adsPower: guiService.adsPower,
        creditCardStore,
        facebookAccountManager,
        reloadFacebookBackend: () => guiService.reloadFacebookBackend(),
        reportsDirectory: appPaths.personalAccountReports,
        logger: appLogger.child("personal-account"),
    });
    businessManagerSessionManager = new PersonalAccountSessionManager({
        adsPower: guiService.adsPower,
        creditCardStore,
        facebookAccountManager: bmAccountManager,
        reloadFacebookBackend: () => guiService.reloadFacebookBackend(),
        reportsDirectory: appPaths.personalAccountReports,
        logger: appLogger.child("business-manager"),
        mode: "businessManager",
    });
    countryCatalog = new CountryCatalog({
        countriesFile: appPaths.countries,
    });
    smsPoolPhoneVerificationManager = new SmsPoolPhoneVerificationManager({
        smsPool: new SmsPool(),
        personalAccountSessionManager,
        countryCatalog,
        logger: appLogger.child("sms-pool-phone"),
    });
    templateManager = new CampaignTemplateManager({
        templatesFile: appPaths.templates,
    });
    languageCatalog = new LanguageCatalog();
    campaignCreationJournal = new CampaignCreationJournal({
        jobsFile: appPaths.campaignCreationJobs,
    });
    backgroundTaskManager = new BackgroundTaskManager({
        journal: new BackgroundTaskJournal({
            tasksFile: appPaths.backgroundTasks,
        }),
        commentConcurrency: 1,
        logger: appLogger.child("tasks"),
        reportManager: taskReportManager,
    });
    await backgroundTaskManager.initialize();
    backgroundTaskManager.subscribe((payload) => {
        sendRendererEvent("tasks:updated", payload);
    });
    adAccountPreferencesStore = new AdAccountPreferencesStore({
        preferencesFile: appPaths.adAccountPreferences,
    });
    pagePreferencesStore = new PagePreferencesStore({ preferencesFile: appPaths.pagePreferences });
    remoteDataCacheStore = new RemoteDataCacheStore({
        cacheFile: appPaths.remoteDataCache,
        imagesDirectory: appPaths.remoteImages,
    });
    creativeLaunchJournal = new CreativeLaunchJournal({ jobsFile: appPaths.creativeLaunchJobs });

    const keitaroGuiService = new KeitaroGuiService({ countryCatalog });
    keitaroGuiService.setConcurrency(restoredState.keitaroConcurrency);
    const keitaroStreamTemplateManager = new KeitaroStreamTemplateManager({
        templatesFile: appPaths.keitaroStreamTemplates,
    });
    const keitaroCampaignSettingsManager = new KeitaroCampaignSettingsManager({
        settingsFile: appPaths.keitaroCampaignSettings,
    });
    await keitaroStreamTemplateManager.list();
    await keitaroCampaignSettingsManager.get();
    spendStore = await new SpendStore({
        databaseFile: appPaths.spendDatabase,
    }).initialize();
    await defaultProfileActivityStore.initialize();
    await defaultProfileActivityStore.farm.recoverInterrupted();
    const spendService = new SpendService({
        store: spendStore,
        guiService,
        facebookAccountManager,
        keitaroGuiService,
        logger: appLogger.child("spend"),
    });
    const spendTaskCoordinator = new SpendTaskCoordinator({
        spendService,
        backgroundTaskManager,
    });
    spendScheduler = new SpendScheduler({
        store: spendStore,
        coordinator: spendTaskCoordinator,
        logger: appLogger.child("spend-scheduler"),
    });

    const { closeSemiautomaticAccountSetup } = registerIpcHandlers({
        copyText: (text) => clipboard.writeText(text),
        crm,
        myrahaMonster,
        autouploadSessionStore,
        ipcMain,
        dialog,
        shell,
        guiService,
        keitaroGuiService,
        keitaroStreamTemplateManager,
        keitaroCampaignSettingsManager,
        spendService,
        spendTaskCoordinator,
        spendScheduler,
        profileActivityStore: defaultProfileActivityStore,
        templateManager,
        appStateStore,
        adAccountPreferencesStore,
        pagePreferencesStore,
        remoteDataCacheStore,
        creativeLaunchJournal,
        creativeManager: createCreativeManager(),
        countryCatalog,
        languageCatalog,
        campaignCreationJournal,
        backgroundTaskManager,
        facebookAccountManager,
        bmAccountManager,
        systemUserManager,
        proxyManager,
        logger: appLogger,
        reportManager: taskReportManager,
        creditCardStore,
        personalAccountSessionManager,
        businessManagerSessionManager,
        smsPoolPhoneVerificationManager,
        getWindow: () => mainWindow,
    });

    const closeAccountSetup = async () => {
        try {
            await closeSemiautomaticAccountSetup();
        } catch {
            appLogger.warn("account_setup.close_failed", "Не вдалося закрити активний профіль напівавтомата");
        }
    };

    mainWindow.on("close", async (event) => {
        if (closeApproved) return;
        event.preventDefault();
        if (closePromptOpen) return;
        closePromptOpen = true;
        if (!await backgroundTaskManager.hasUnfinished()) {
            await closeAccountSetup();
            await smsPoolPhoneVerificationManager?.stopAll();
            await personalAccountSessionManager?.disconnectAll();
            await businessManagerSessionManager?.disconnectAll();
            spendScheduler?.stop();
            spendStore?.close();
            await appLogger.flush();
            closeApproved = true;
            mainWindow.close();
            return;
        }
        const answer = await dialog.showMessageBox(mainWindow, {
            type: "warning",
            buttons: [
                "Залишити програму відкритою",
                "Зупинити задачі й вийти",
            ],
            defaultId: 0,
            cancelId: 0,
            title: "Є незавершені задачі",
            message: "Активні задачі буде зупинено після поточного безпечного етапу.",
            detail: "Уже прийнята Meta дія може завершитися. Відомі Graph ID залишаться у журналі.",
        });
        if (answer.response !== 1) {
            closePromptOpen = false;
            return;
        }

        sendRendererEvent("app:close-blocked", {
            message: "Безпечно зупиняємо активні задачі…",
        });
        await backgroundTaskManager.shutdown();
        await closeAccountSetup();
        await smsPoolPhoneVerificationManager?.stopAll();
        await personalAccountSessionManager?.disconnectAll();
        await businessManagerSessionManager?.disconnectAll();
        spendScheduler?.stop();
        spendStore?.close();
        await appLogger.flush();
        closeApproved = true;
        mainWindow.close();
    });

    if (isDevelopment) {
        await mainWindow.loadURL("http://127.0.0.1:5173");
    } else {
        await mainWindow.loadFile(appPaths.renderer);
    }
    spendScheduler.start();
}


app.whenReady().then(createWindow).catch((error) => {
    appLogger?.error("app.start.failed", "Не вдалося запустити AdsBot GUI", { error });
    dialog.showErrorBox("Не вдалося запустити AdsBot GUI", error.message);
    app.quit();
});

process.on("unhandledRejection", (error) => {
    appLogger?.error("process.unhandled_rejection", "Необроблена Promise-помилка", { error });
});

process.on("uncaughtException", (error) => {
    appLogger?.error("process.uncaught_exception", "Необроблена помилка process", { error });
    Promise.resolve(appLogger?.flush()).finally(() => app.quit());
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
        app.quit();
    }
});

app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});
