import { Request, Response } from 'express';
import { AddonsEntity, AddonType, ConfigObject, ThirdParty } from '../config';
import { Octokit } from 'octokit';
import * as cron from 'node-cron';
import {
    DatabaseFactory,
    DatabaseModel,
    DownloadCountFactory,
    DownloadCountModel,
    OldVersionFactory,
} from './models/database';
import { Sequelize } from 'sequelize';
import { JenkinsAPI } from 'jenkins';
import axios from 'axios';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Archiver = require('archiver');
import { WeblinkSync } from './weblink';
import {
    BlueprintCatalog,
    buildCatalog,
    parseBlueprintId,
    resolveBlueprintFile,
} from './blueprintCatalog';
import { AdminGithubConfig, AdminManager } from './admin';
import { AuthConfig, AuthManager } from './auth';
import { BlogConfig, BlogManager } from './blog';
import { ConfigStore } from './configStore';
import { ContributorsManager } from './contributors';
import { pickJarAsset } from './jarAsset';
import { SubmissionManager } from './submissions';
import { ServerStats } from './serverStats';
import { StatsManager } from './stats';

const { throttling } = require('@octokit/plugin-throttling');

// Ensure the data/ directory exists for Auth.sqlite + weblink clone.
try {
    fs.mkdirSync('./../data', { recursive: true });
} catch (e) {}

export default class ApiManager {
    config: ConfigObject;
    addons: AddonType[] = [];
    octokit: Octokit;
    jenkins: JenkinsAPI = require('jenkins')({ baseUrl: 'https://ci.codemc.io' });
    tutorial = fs.readFileSync('../Installation-Guide.txt');
    thirdParty: ThirdParty = JSON.parse(fs.readFileSync('./../thirdparty.json').toString());

    weblink: WeblinkSync = this.createWeblinkSync();
    blueprintCatalog: BlueprintCatalog = {
        blueprints: [],
        bundles: [],
        tags: {},
        gameModes: {},
        generatedAt: 0,
    };

    authSequelize = new Sequelize('auth', 'user', 'password', {
        host: 'localhost',
        dialect: 'sqlite',
        logging: false,
        storage: './../data/Auth.sqlite',
    });
    auth: AuthManager = new AuthManager(this.loadAuthConfig(), this.authSequelize);
    configStore: ConfigStore;
    admin: AdminManager;
    submissions: SubmissionManager = new SubmissionManager(this.auth, this.weblink, this.loadSubmissionsConfig());

    blogSequelize = new Sequelize('blog', 'user', 'password', {
        host: 'localhost',
        dialect: 'sqlite',
        logging: false,
        storage: './../data/Blog.sqlite',
    });
    serverStats: ServerStats = new ServerStats();
    stats: StatsManager = new StatsManager({
        serverCount: () => this.serverStats.servers,
        siteDownloads: () => {
            const out: Record<string, number> = {};
            for (const a of this.addons) if (typeof a.downloads === 'number') out[a.name] = a.downloads;
            return out;
        },
        addons: () => (this.config ? this.config.addons : []),
        octokit: () => this.octokit,
        curseforgeKey: this.loadCurseforgeKey(),
    });
    contributors: ContributorsManager = new ContributorsManager(
        () => this.octokit,
        this.loadContributorAliases(),
    );
    blog: BlogManager = new BlogManager(this.auth, this.blogSequelize, this.loadBlogConfig());

    jarSequelize = new Sequelize('database', 'user', 'password', {
        host: 'localhost',
        dialect: 'sqlite',
        logging: false,
        storage: './../JarCache.sqlite',
    });

    jarCache = DatabaseFactory(this.jarSequelize);
    oldVersionCache = OldVersionFactory(this.jarSequelize);

    downloadCount = DownloadCountFactory(
        new Sequelize('database', 'user', 'password', {
            host: 'localhost',
            dialect: 'sqlite',
            logging: false,
            storage: './../Downloads.sqlite',
        }),
    );

    /** Resolves once all three JAR/count caches have been synced. */
    private cachesReady!: Promise<void>;
    /** Addons with no cached JAR yet — drained ahead of the round-robin. */
    private readonly pendingAssets: AddonsEntity[] = [];
    /** Pinned versions missing from the old-version cache. */
    private readonly pendingOldVersions: { addon: string; version: string }[] = [];
    /** Addons already looked up in the JAR cache, so we only query once. */
    private readonly checkedAssets = new Set<string>();
    /** `name@version` pairs already looked up in the old-version cache. */
    private readonly checkedOldVersions = new Set<string>();
    /** Round-robin cursors over the effective addon list. */
    private updateAddon = 0;
    private updateCiAddon = 0;
    /** How many GitHub fetches to make per cron tick (env.github_downloads). */
    private readonly repeats: number = 1;

    constructor(private readonly configConstructor: ConfigObject) {
        let env: {
            github_token?: string;
            github_downloads?: number;
            discord_error_webhook_url?: string;
            port?: number;
        } = {};
        try {
            env = require('./../../env.json');
        } catch {
            /* env.json is optional */
        }
        this.repeats = env?.github_downloads ? env.github_downloads : 1;
        const CustomOctokit = Octokit.plugin(throttling);
        this.octokit = new CustomOctokit({
            auth: env?.github_token ? env.github_token : '',
        });
        this.configStore = new ConfigStore(configConstructor, this.authSequelize);
        this.admin = new AdminManager(
            this.auth,
            this.configStore,
            () => this.reload(),
            this.loadAdminGithubConfig(),
        );
        this.config = configConstructor;
    }

    /**
     * Kick off all startup work: database syncs, the first bStats/blueprint
     * fetches and the cron jobs. Call once, right after construction.
     */
    start(): void {
        this.auth.start();
        this.serverStats.start();
        this.contributors.start();
        this.blog.start();

        this.cachesReady = Promise.all([
            this.downloadCount.sync(),
            this.oldVersionCache.sync(),
            this.jarCache.sync(),
        ]).then(() => undefined);

        // Once the override layer has loaded from disk, swap in the effective
        // config and (re)build the derived addons array off it.
        this.configStore
            .start()
            .then(() => this.reload())
            .catch((err) => console.error('[api] initial configStore load failed:', err));

        this.startPollingCron();
        this.refreshBlueprints().catch(() => undefined); // logs its own errors
    }

    /**
     * Poll GitHub + Jenkins for the addons in the *effective* config, so addons
     * added or edited through the admin interface are picked up without a
     * restart. The queues are filled by refreshWorkQueues().
     */
    private startPollingCron(): void {
        cron.schedule('*/6 * * * *', () => {
            const logErr = (name: string) => (e: unknown) =>
                console.error(`[cron] ${name} failed:`, (e as Error)?.message ?? e);
            this.generateDownloads().catch(logErr('download counts'));
            this.refreshBlueprints().catch(logErr('blueprints'));
            const addons = this.config.addons;
            if (addons.length === 0) return;
            this.pollReleases(addons, logErr);
            for (let i = 0; i < 4; i++) {
                if (this.updateCiAddon >= addons.length) this.updateCiAddon = 0;
                const addon = addons[this.updateCiAddon++];
                this.updateJenkins(addon).catch(logErr(addon.name));
            }
        });
    }

    /** One cron tick of GitHub release work: backlog first, then the round-robin refresh. */
    private pollReleases(addons: AddonsEntity[], logErr: (name: string) => (e: unknown) => void): void {
        if (this.pendingAssets.length > 0) {
            for (let i = 0; i < Math.min(this.pendingAssets.length, this.repeats); i++) {
                const addon = this.pendingAssets.shift() as AddonsEntity;
                this.updateAsset(addon).catch(logErr(addon.name));
            }
        } else if (this.pendingOldVersions.length > 0) {
            for (let i = 0; i < Math.min(this.pendingOldVersions.length, this.repeats); i++) {
                const pending = this.pendingOldVersions.shift() as { addon: string; version: string };
                this.downloadOldVersion(pending).catch(logErr(pending.addon));
            }
        } else {
            for (let i = 0; i < this.repeats; i++) {
                // Re-check the bound each pass: the list can shrink under us.
                if (this.updateAddon >= addons.length) this.updateAddon = 0;
                const addon = addons[this.updateAddon++];
                this.updateAsset(addon).catch(logErr(addon.name));
            }
        }
    }

    /**
     * Seed the download counters and the fetch backlog from the effective
     * config. Safe to call repeatedly — addons and versions already looked up
     * are remembered and not re-queried.
     */
    private async refreshWorkQueues(): Promise<void> {
        await this.cachesReady;
        // Sequential on purpose: SQLite, and the backlog order follows config order.
        for (const addon of this.config.addons) await this.queueAddon(addon);
        await this.generateDownloads();
    }

    /** Ensure one addon has a download counter, and queue any JAR it is missing. */
    private async queueAddon(addon: AddonsEntity): Promise<void> {
        if (addon.name !== 'BentoBox') {
            const counted: DownloadCountModel | null = await this.downloadCount.findOne({
                where: { name: addon.name },
            });
            if (counted === null) {
                await this.downloadCount.create({ name: addon.name, downloads: 0 });
            }
        }
        if (!this.checkedAssets.has(addon.name)) {
            this.checkedAssets.add(addon.name);
            const cached: DatabaseModel | null = await this.jarCache.findOne({
                where: { name: addon.name },
            });
            if (cached === null) this.pendingAssets.push(addon);
        }
        for (const version of Object.values(addon.versions || {})) {
            const key = `${addon.name}@${version}`;
            if (this.checkedOldVersions.has(key)) continue;
            this.checkedOldVersions.add(key);
            const have = await this.oldVersionCache
                .findAll({ where: { name: addon.name, version } })
                .then((r) => r && r.length > 0);
            if (!have) this.pendingOldVersions.push({ addon: addon.name, version });
        }
    }

    private async rebuildAddons(): Promise<void> {
        const next: AddonType[] = [];
        for (const addon1 of this.config.addons) {
            const cached = await this.jarCache.findOne({ where: { name: addon1.name } });
            const versions = {
                latest: cached?.version || '0',
                beta: cached?.ciId?.toString() || '0',
                ...addon1.versions,
            };
            next.push({
                name: addon1.name,
                description: addon1.description,
                gamemode: addon1.gamemode,
                github: addon1.github,
                versions: versions,
            });
        }
        // Replace contents in-place so any captured references stay valid.
        this.addons.length = 0;
        this.addons.push(...next);
    }

    async reload(): Promise<void> {
        this.config = this.configStore.getEffectiveConfig();
        await this.rebuildAddons();
        // Queue any addon the admin just added so the next tick fetches its JAR.
        await this.refreshWorkQueues();
    }

    private createWeblinkSync(): WeblinkSync {
        let overrides: Partial<{ url: string; path: string; branch: string }> = {};
        try {
            const env = require('./../../env.json');
            if (env?.weblink) overrides = env.weblink;
        } catch {
            /* env.json is optional */
        }
        return new WeblinkSync(overrides);
    }

    private loadContributorAliases(): Record<string, string> {
        try {
            return require('./../../env.json')?.contributor_aliases ?? {};
        } catch {
            return {}; // env.json is optional
        }
    }

    private loadSubmissionsConfig() {
        try {
            const env = require('./../../env.json');
            if (env?.weblink_github_token) {
                return {
                    weblinkRepo: { owner: 'BentoBoxWorld', repo: 'weblink' },
                    weblinkToken: env.weblink_github_token as string,
                    weblinkBranch: env.weblink?.branch || 'master',
                };
            }
        } catch {
            /* env.json is optional */
        }
        return null;
    }

    private loadAdminGithubConfig(): AdminGithubConfig | null {
        try {
            const env = require('./../../env.json');
            const cfg = env?.admin_github;
            if (
                cfg &&
                typeof cfg.token === 'string' &&
                cfg.token.trim() &&
                typeof cfg.owner === 'string' &&
                typeof cfg.repo === 'string' &&
                typeof cfg.branch === 'string'
            ) {
                return {
                    owner: cfg.owner,
                    repo: cfg.repo,
                    branch: cfg.branch,
                    token: cfg.token,
                };
            }
        } catch {
            /* env.json is optional */
        }
        return null;
    }

    private loadAuthConfig(): AuthConfig | null {
        try {
            const env = require('./../../env.json');
            const inProd = process.env.NODE_ENV === 'production';
            if (env?.discord_client_id && env.discord_client_secret && env.discord_redirect_uri) {
                const adminDiscordIds = Array.isArray(env.admin_discord_ids)
                    ? (env.admin_discord_ids as unknown[]).filter((x): x is string => typeof x === 'string')
                    : [];
                const blogAuthorDiscordIds = Array.isArray(env.blog_author_discord_ids)
                    ? (env.blog_author_discord_ids as unknown[]).filter(
                          (x): x is string => typeof x === 'string',
                      )
                    : [];
                return {
                    clientId: env.discord_client_id,
                    clientSecret: env.discord_client_secret,
                    redirectUri: env.discord_redirect_uri,
                    cookieSecure: inProd,
                    adminDiscordIds,
                    blogAuthorDiscordIds,
                    cookieDomain: typeof env.cookie_domain === 'string' ? env.cookie_domain : undefined,
                };
            }
        } catch {
            /* env.json is optional */
        }
        return null;
    }

    private loadCurseforgeKey(): string | undefined {
        try {
            const env = require('./../../env.json');
            if (typeof env?.curseforge_api_key === 'string' && env.curseforge_api_key) return env.curseforge_api_key;
        } catch {
            /* env.json is optional */
        }
        return undefined;
    }

    private loadBlogConfig(): BlogConfig {
        let baseUrl: string | undefined;
        let discordWebhookPath: string | undefined;
        let giscus: BlogConfig['giscus'];
        try {
            const env = require('./../../env.json');
            if (typeof env?.blog_base_url === 'string') baseUrl = env.blog_base_url;
            if (typeof env?.discord_blog_webhook_url === 'string') {
                discordWebhookPath = env.discord_blog_webhook_url;
            }
            const g = env?.giscus;
            if (
                g &&
                typeof g.repo === 'string' &&
                typeof g.repoId === 'string' &&
                typeof g.category === 'string' &&
                typeof g.categoryId === 'string'
            ) {
                giscus = {
                    repo: g.repo,
                    repoId: g.repoId,
                    category: g.category,
                    categoryId: g.categoryId,
                    mapping: typeof g.mapping === 'string' ? g.mapping : undefined,
                    theme: typeof g.theme === 'string' ? g.theme : undefined,
                };
            }
        } catch {
            /* env.json is optional */
        }
        return {
            baseUrl,
            discordWebhookPath,
            giscus,
            imageDir: './../data/blog/images',
        };
    }

    async refreshBlueprints() {
        try {
            await this.weblink.sync();
            this.blueprintCatalog = buildCatalog(this.weblink.blueprintsDir);
        } catch (err) {
            console.error('[blueprints] refresh failed:', (err as Error).message);
        }
    }

    async updateJenkins(addon: AddonsEntity) {
        const project = addon.ci;
        const addonDatabase: DatabaseModel | null = await this.jarCache.findOne({ where: { name: addon.name } });
        if (addonDatabase === null) return;
        const latestJenkins = await this.getLatestJenkins(addon);
        if (latestJenkins === null) return; // nothing has ever built successfully
        if (addonDatabase.ciId && addonDatabase.ciId === latestJenkins) return;
        const { artifacts = [] } = await this.getBuild(project, latestJenkins);
        let assetURL: string | undefined;
        if (artifacts.length === 1) {
            assetURL = artifacts[0].fileName;
        } else {
            for (let i = 0; i < artifacts.length; i++) {
                if (
                    !artifacts[i].fileName
                        .toLowerCase()
                        .match(`[a-zA-Z]{3,20}-[0-9.]{1,10}(?:-snapshot-b[0-9]{0,20})?.jar`) &&
                    i + 1 != artifacts.length
                )
                    continue;
                assetURL = artifacts[i].fileName;
            }
        }
        if (!assetURL) return;
        const buffer = await this.getBase64(
            `https://ci.codemc.io/job/${project.split('/')[0]}/job/${
                project.split('/')[1]
            }/lastSuccessfulBuild/artifact/target/${assetURL}`,
        );
        await addonDatabase.update({
            ci: buffer,
            ciId: latestJenkins,
            ciJarFile: assetURL,
        });
        const liveAddon = this.addons.find((a) => a.name === addon.name);
        if (liveAddon) liveAddon.versions.beta = String(latestJenkins);
    }

    /** Number of the project's last successful build, or null if it has none. */
    async getLatestJenkins(addon: AddonsEntity): Promise<number | null> {
        const job = await this.getJob(addon.ci);
        return job.lastSuccessfulBuild?.number ?? null;
    }

    getJob(project: string): Promise<{ lastSuccessfulBuild?: { number: number } | null }> {
        return new Promise((res, rej) => {
            this.jenkins.job.get(project, (err, data) => {
                if (err || !data) rej(err ?? new Error(`no reply from Jenkins for ${project}`));
                else res(data);
            });
        });
    }

    getBuild(project: string, build: number): Promise<{ artifacts?: { fileName: string }[] }> {
        return new Promise((res, rej) => {
            this.jenkins.build.get(project, build, (err, data) => {
                if (err || !data) rej(err ?? new Error(`no reply from Jenkins for ${project} #${build}`));
                else res(data);
            });
        });
    }

    async updateAsset(addon: AddonsEntity) {
        let latestRelease;
        try {
            latestRelease = await this.octokit.rest.repos.getLatestRelease({
                owner: addon.github.split('/')[0],
                repo: addon.github.split('/')[1],
            });
        } catch (e) {
            const data = await this.octokit.rest.repos.listReleases({
                owner: addon.github.split('/')[0],
                repo: addon.github.split('/')[1],
            });
            latestRelease = await this.octokit.rest.repos.getRelease({
                owner: addon.github.split('/')[0],
                repo: addon.github.split('/')[1],
                release_id: data.data[data.data.length - 1].id,
            });
        }

        const addonDatabase: DatabaseModel | null = await this.jarCache.findOne({ where: { name: addon.name } });

        const assetURL = pickJarAsset(latestRelease.data.assets, addon);
        if (!assetURL) return;
        // Compare the file name too: a release's assets can be corrected after we cached it.
        if (
            addonDatabase &&
            String(latestRelease.data.id) === String(addonDatabase.releaseId) &&
            assetURL.name === addonDatabase.releaseJarFile
        ) {
            return;
        }
        const asset = await this.octokit.rest.repos.getReleaseAsset({
            owner: addon.github.split('/')[0],
            repo: addon.github.split('/')[1],
            asset_id: assetURL.id,
            headers: {
                accept: 'application/octet-stream',
            },
        });
        if (addonDatabase === null) {
            await this.jarCache.create({
                name: addon.name,
                release: Buffer.from(<ArrayBuffer>(<unknown>asset.data)),
                releaseId: latestRelease.data.id,
                releaseJarFile: assetURL.name,
                lastUpdated: Date.now(),
                version: latestRelease.data.tag_name,
            });
        } else {
            await addonDatabase.update({
                release: Buffer.from(<ArrayBuffer>(<unknown>asset.data)),
                releaseId: latestRelease.data.id,
                releaseJarFile: assetURL.name,
                lastUpdated: Date.now(),
                version: latestRelease.data.tag_name,
            });
        }
        const liveEntry = this.addons.find((a) => a.name === addon.name);
        if (liveEntry) liveEntry.versions['latest'] = latestRelease.data.tag_name;
    }

    manageRequest(req: Request, res: Response) {
        const endpoint = req.url.slice(5).split('?')[0].split('#')[0];
        switch (endpoint) {
            case 'presets':
                res.setHeader('Content-Type', 'application/json');
                res.send(this.config.presets);
                res.end();
                break;

            case 'addons':
                res.setHeader('Content-Type', 'application/json');
                res.send(this.addons);
                res.end();
                break;
            case 'thirdparty':
                res.setHeader('Content-Type', 'application/json');
                res.send(this.thirdParty);
                res.end();
                break;
            case 'blueprints':
                res.setHeader('Content-Type', 'application/json');
                res.send(this.blueprintCatalog);
                res.end();
                break;
            case 'blueprints/download':
                this.downloadBlueprintFile(req, res);
                break;
            case 'blueprints/zip':
                this.downloadBlueprintZip(req, res).catch((err) => this.failRequest(res, 'blueprint zip', err));
                break;
            case 'generate':
                this.generateZIP(req, res).catch((err) => this.failRequest(res, 'zip generation', err));
                break;
            default:
                res.setHeader('Content-Type', 'application/json');
                res.send({ Error: 404 });
                res.statusCode = 404;
                res.end();
        }
    }

    /** Log a failed async request handler and end the response if nothing was sent yet. */
    private failRequest(res: Response, what: string, err: unknown): void {
        console.error(`[api] ${what} failed:`, (err as Error)?.message ?? err);
        if (!res.headersSent) res.status(500).json({ Error: 500 });
        else res.end();
    }

    async generateZIP(req: Request, res: Response) {
        const downloadArg = req.query.downloads;
        let version = req.query.version ? req.query.version : 'latest';
        if (!downloadArg) {
            res.setHeader('Content-Type', 'application/json');
            res.send({ Error: 400, Reason: 'No Addons Selected' });
            res.statusCode = 400;
            res.end();
            return;
        }
        let addonNames: string[];
        try {
            addonNames = JSON.parse(decodeURI(downloadArg.toString()));
            if (addonNames.length === 0) {
                res.setHeader('Content-Type', 'application/json');
                res.send({ Error: 400, Reason: 'No Addons Selected' });
                res.statusCode = 400;
                res.end();
                return;
            }
        } catch {
            res.setHeader('Content-Type', 'application/json');
            res.send({ Error: 400, Reason: 'Not Valid Json' });
            res.statusCode = 400;
            res.end();
            return;
        }
        let doReturn = false;
        addonNames.forEach((addon) => {
            // Ignore The Weird Casts, Just to remove IDE errors (:
            if (!doReturn && typeof (<string | number>addon) !== 'string') {
                res.setHeader('Content-Type', 'application/json');
                res.send({ Error: 400, Reason: 'Not A Valid String' });
                res.statusCode = 400;
                res.end();
                doReturn = true;
            }
            return addon;
        });
        if (doReturn) return;
        const addons: AddonType[] = [];
        addonNames.forEach((addon) => {
            if (doReturn) return;
            const addonByType = this.addons.filter((a) => a.name === addon);
            if (addonByType.length === 0 || addon.toLowerCase() === 'bentobox') {
                res.setHeader('Content-Type', 'application/json');
                res.send({ Error: 400, Reason: 'Invalid Addon' });
                res.statusCode = 400;
                res.end();
                doReturn = true;
                return;
            }
            addons.push(addonByType[0]);
        });
        if (doReturn) return;

        const archive = Archiver('zip');

        archive.on('error', function (err) {
            res.status(500).send({ error: err.message });
        });

        archive.on('end', function () {
            res.end();
        });

        res.attachment('bentobox.zip');

        archive.pipe(res);

        if (version === 'beta') {
            const bentoBoxJar: DatabaseModel | null = await this.jarCache.findOne({ where: { name: 'BentoBox' } });
            if (bentoBoxJar) {
                if (bentoBoxJar.ci && bentoBoxJar.ciJarFile) {
                    archive.append(bentoBoxJar.ci, { name: bentoBoxJar.ciJarFile });
                }
            }
        } else if (version === 'latest') {
            const bentoBoxJar: DatabaseModel | null = await this.jarCache.findOne({ where: { name: 'BentoBox' } });
            if (bentoBoxJar) {
                archive.append(bentoBoxJar.release, { name: bentoBoxJar.releaseJarFile });
            }
        } else {
            const bentoBoxVersions = await this.oldVersionCache.findAll({
                where: {
                    name: 'BentoBox',
                },
            });
            const bentoBoxJar = bentoBoxVersions.find((a) => {
                const bentoBox = this.config.addons.find((c) => c.name === 'BentoBox');
                if (!bentoBox?.versions) return false;
                return a.version === bentoBox.versions[<string>version];
            });
            if (bentoBoxJar) {
                archive.append(bentoBoxJar.release, { name: bentoBoxJar.releaseJarFile });
            }
        }
        archive.append(
            this.tutorial
                .toString()
                .replace(
                    '{[setup-info]}',
                    `Addons: ${addons.map(
                        (a) => `\n   ${a.name}`,
                    )} \n\nSetup Link: https://download.bentobox.world/custom${
                        version && version !== 'latest' ? `?v=${version}` : ''
                    }#${'[' + addonNames.map((a) => '"' + a + '"').join(',') + ']'}`,
                ),
            {
                name: 'Installation-Guide.txt',
            },
        );
        for (const addon of addons) {
            if (typeof version !== 'string') version = 'latest';
            if (version === 'beta') {
                const addonJar: DatabaseModel | null = await this.jarCache.findOne({ where: { name: addon.name } });
                if (addonJar) {
                    if (addonJar.ci && addonJar.ciJarFile) {
                        archive.append(addonJar.ci, { name: 'BentoBox/addons/' + addonJar.ciJarFile });
                    }
                }
            } else if (version === 'latest') {
                const addonJar: DatabaseModel | null = await this.jarCache.findOne({ where: { name: addon.name } });
                if (addonJar) {
                    archive.append(addonJar.release, { name: 'BentoBox/addons/' + addonJar.releaseJarFile });
                }
            } else {
                const addonVersions = await this.oldVersionCache.findAll({
                    where: {
                        name: addon.name,
                    },
                });
                const addonJar = addonVersions.find((a) => a.version === addon.versions[<string>version]);
                if (addonJar) {
                    archive.append(addonJar.release, { name: 'BentoBox/addons/' + addonJar.releaseJarFile });
                }
            }
        }
        await archive.finalize();

        for (const addon of addons) {
            await this.updateDownloadCount(addon.name);
        }
    }

    downloadBlueprintFile(req: Request, res: Response) {
        const id = typeof req.query.id === 'string' ? req.query.id : '';
        const type = req.query.type === 'bundle' ? 'bundle' : 'blueprint';
        const ext = type === 'bundle' ? '.json' : '.blueprint';
        const abs = resolveBlueprintFile(this.weblink.blueprintsDir, id, ext);
        if (!abs) {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 404;
            res.send({ Error: 404, Reason: 'Unknown blueprint' });
            res.end();
            return;
        }
        const filename = path.basename(abs);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        fs.createReadStream(abs).pipe(res);
    }

    async downloadBlueprintZip(req: Request, res: Response) {
        const idsParam = typeof req.query.ids === 'string' ? req.query.ids : '';
        const gameMode = typeof req.query.gameMode === 'string' ? req.query.gameMode : '';
        const entries: Array<{ abs: string; name: string }> = [];

        if (gameMode) {
            const parsed = parseBlueprintId(`${gameMode}/stub`);
            if (!parsed) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.send({ Error: 400, Reason: 'Invalid gameMode' });
                res.end();
                return;
            }
            for (const bp of this.blueprintCatalog.blueprints) {
                if (bp.gameMode === gameMode) {
                    const abs = path.resolve(this.weblink.blueprintsDir, bp.file);
                    entries.push({ abs, name: bp.file });
                }
            }
            for (const bd of this.blueprintCatalog.bundles) {
                if (bd.gameMode === gameMode) {
                    const abs = path.resolve(this.weblink.blueprintsDir, bd.file);
                    entries.push({ abs, name: bd.file });
                }
            }
        } else if (idsParam) {
            let ids: unknown;
            try {
                ids = JSON.parse(decodeURIComponent(idsParam));
            } catch {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.send({ Error: 400, Reason: 'Not Valid Json' });
                res.end();
                return;
            }
            if (!Array.isArray(ids) || ids.length === 0) {
                res.setHeader('Content-Type', 'application/json');
                res.statusCode = 400;
                res.send({ Error: 400, Reason: 'No Blueprints Selected' });
                res.end();
                return;
            }
            for (const id of ids) {
                if (typeof id !== 'string') continue;
                const abs = resolveBlueprintFile(this.weblink.blueprintsDir, id, '.blueprint');
                if (abs) {
                    const parsed = parseBlueprintId(id);
                    if (parsed) entries.push({ abs, name: `${parsed.gameMode}/${parsed.name}.blueprint` });
                    continue;
                }
                const absBundle = resolveBlueprintFile(this.weblink.blueprintsDir, id, '.json');
                if (absBundle) {
                    const parsed = parseBlueprintId(id);
                    if (parsed) entries.push({ abs: absBundle, name: `${parsed.gameMode}/${parsed.name}.json` });
                }
            }
        } else {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 400;
            res.send({ Error: 400, Reason: 'Provide ids or gameMode' });
            res.end();
            return;
        }

        if (entries.length === 0) {
            res.setHeader('Content-Type', 'application/json');
            res.statusCode = 404;
            res.send({ Error: 404, Reason: 'No matching blueprints' });
            res.end();
            return;
        }

        const archive = Archiver('zip');
        archive.on('error', (err) => {
            res.status(500).send({ error: err.message });
        });
        archive.on('end', () => res.end());

        const zipName = gameMode ? `blueprints-${gameMode}.zip` : 'blueprints.zip';
        res.attachment(zipName);
        archive.pipe(res);
        for (const e of entries) {
            archive.file(e.abs, { name: e.name });
        }
        await archive.finalize();
    }

    async updateDownloadCount(addon: string) {
        const addonDatabase: DownloadCountModel | null = await this.downloadCount.findOne({
            where: { name: addon },
        });
        if (addonDatabase !== null) {
            await addonDatabase.update({ downloads: addonDatabase.downloads + 1 });
        }
    }

    async generateDownloads() {
        await Promise.all(
            this.addons.map(async (a) => {
                const downloadCount = await this.downloadCount.findOne({ where: { name: a.name } });
                a.downloads = downloadCount?.downloads;
            }),
        );
    }

    getBase64(url: string) {
        return axios
            .get(url, {
                responseType: 'arraybuffer',
            })
            .then((response) => Buffer.from(response.data, 'binary'));
    }

    async downloadOldVersion(details: { addon: string; version: string }) {
        let release;
        const addon: AddonType | AddonsEntity | undefined =
            details.addon === 'BentoBox'
                ? this.config.addons.find((a) => a.name === 'BentoBox')
                : this.addons.find((a) => a.name === details.addon);
        if (!addon) return;
        try {
            release = await this.octokit.rest.repos.getReleaseByTag({
                owner: addon.github.split('/')[0],
                repo: addon.github.split('/')[1],
                tag: details.version,
            });
        } catch (e) {
            return;
        }

        const releaseFiles = await this.octokit.rest.repos.listReleaseAssets({
            owner: addon.github.split('/')[0],
            repo: addon.github.split('/')[1],
            release_id: release.data.id,
        });

        const assetURL = pickJarAsset(releaseFiles.data, addon);
        if (!assetURL) return;
        const asset = await this.octokit.rest.repos.getReleaseAsset({
            owner: addon.github.split('/')[0],
            repo: addon.github.split('/')[1],
            asset_id: assetURL.id,
            headers: {
                accept: 'application/octet-stream',
            },
        });
        const addonVersion = await this.oldVersionCache.findOne({
            where: {
                name: addon.name,
                version: release.data.tag_name,
            },
        });
        if (addonVersion) {
            console.log(
                "Addon Already Exists... Report This Issue. Details: { name: '" +
                    addon.name +
                    "', version: '" +
                    release.data.tag_name +
                    "' }",
            );
            await addonVersion.update({
                name: addon.name,
                release: Buffer.from(<ArrayBuffer>(<unknown>asset.data)),
                releaseId: release.data.id,
                releaseJarFile: assetURL.name,
                version: release.data.tag_name,
            });
        } else {
            await this.oldVersionCache.create({
                name: addon.name,
                release: Buffer.from(<ArrayBuffer>(<unknown>asset.data)),
                releaseId: release.data.id,
                releaseJarFile: assetURL.name,
                version: release.data.tag_name,
            });
        }
    }
}
