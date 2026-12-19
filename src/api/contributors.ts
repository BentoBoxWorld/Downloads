import axios from 'axios';
import * as cron from 'node-cron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Request, Response } from 'express';
import { Octokit } from 'octokit';

/**
 * Everyone who has committed to a public BentoBoxWorld repo, for the
 * /contributors page. Refreshed from GitHub daily and persisted, so restarts
 * don't refetch. Avatars are copied locally: visitors never contact GitHub,
 * and the CSP needs no extra image host.
 */

const ORG = 'BentoBoxWorld';
const STATE_FILE = path.resolve('./../data/Contributors.json');
const AVATAR_DIR = path.resolve('./../data/contributors');
const AVATAR_SIZE = 128;
const MAX_AGE_MS = 20 * 60 * 60 * 1000;

/** Automation that GitHub reports as ordinary users. Real bots have type "Bot". */
const IGNORED = new Set(['claude', 'copilot', 'mt-gitlocalize']);

const IMAGE_TYPES: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
};

/** One row of GitHub's "list repository contributors" response. */
export interface RepoContributor {
    id?: number;
    login?: string;
    type: string;
    avatar_url?: string;
    contributions: number;
}

export interface Contributor {
    id: number;
    login: string;
    avatarUrl: string;
    /** File name in AVATAR_DIR, once downloaded. */
    avatarFile?: string;
    commits: number;
    projects: number;
}

interface ContributorsState {
    updatedAt: number;
    projects: number;
    contributors: Contributor[];
}

/**
 * Combine per-repo contributor lists into one, most commits first. `aliases`
 * maps second accounts to the main login they are counted under.
 */
export function mergeContributors(repos: RepoContributor[][], aliases: Record<string, string> = {}): Contributor[] {
    const mainLogin = new Map(Object.entries(aliases).map(([from, to]) => [from.toLowerCase(), to]));
    const people = new Map<string, Contributor & { repos: Set<number> }>();
    repos.forEach((list, repo) => {
        for (const c of list) {
            if (c.type !== 'User' || !c.login || !c.id || IGNORED.has(c.login.toLowerCase())) continue;
            const alias = mainLogin.get(c.login.toLowerCase());
            const login = alias ?? c.login;
            let person = people.get(login);
            if (!person) {
                person = { id: 0, login, avatarUrl: '', commits: 0, projects: 0, repos: new Set() };
                people.set(login, person);
            }
            // The profile always comes from the main account.
            if (!alias) {
                person.id = c.id;
                person.avatarUrl = c.avatar_url ?? '';
            }
            person.commits += c.contributions;
            person.repos.add(repo);
        }
    });
    return Array.from(people.values())
        .map(({ repos: worked, ...person }) => ({ ...person, projects: worked.size }))
        .sort((a, b) => b.commits - a.commits || a.login.localeCompare(b.login));
}

export class ContributorsManager {
    private state: ContributorsState | null = null;

    constructor(private readonly octokit: () => Octokit, private readonly aliases: Record<string, string> = {}) {
        try {
            const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
            if (Array.isArray(parsed?.contributors)) this.state = parsed;
        } catch {
            /* no saved state yet */
        }
    }

    /** Refresh if the saved list is missing or old, then daily. Call once. */
    start(): void {
        const run = (): void => {
            this.refresh().catch((e) => console.error('[contributors] refresh failed:', e?.message ?? e));
        };
        if (Date.now() - (this.state?.updatedAt ?? 0) > MAX_AGE_MS) run();
        cron.schedule('41 4 * * *', run);
    }

    /** Any GitHub failure aborts, keeping the previous list rather than a partial one. */
    async refresh(): Promise<void> {
        const octokit = this.octokit();
        const all = await octokit.paginate(octokit.rest.repos.listForOrg, {
            org: ORG,
            type: 'public',
            per_page: 100,
        });
        const repos = all.filter((r) => !r.fork);
        const lists: RepoContributor[][] = [];
        for (const r of repos) {
            const list = await octokit.paginate(octokit.rest.repos.listContributors, {
                owner: ORG,
                repo: r.name,
                per_page: 100,
            });
            lists.push(list.filter(Boolean) as RepoContributor[]);
        }
        const contributors = mergeContributors(lists, this.aliases);
        if (contributors.length === 0) throw new Error('GitHub returned no contributors');
        await this.fetchAvatars(contributors);

        this.state = { updatedAt: Date.now(), projects: repos.length, contributors };
        fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2));
        console.log(`[contributors] ${contributors.length} people across ${repos.length} projects`);
    }

    /** Copy avatars into AVATAR_DIR. A failed download keeps the previous copy. */
    private async fetchAvatars(people: Contributor[]): Promise<void> {
        fs.mkdirSync(AVATAR_DIR, { recursive: true });
        const previous = new Map(this.state?.contributors.map((p) => [p.id, p.avatarFile]));
        let failed = 0;
        for (const p of people) {
            p.avatarFile = previous.get(p.id);
            try {
                const url = new URL(p.avatarUrl);
                url.searchParams.set('s', String(AVATAR_SIZE));
                const res = await axios.get(url.toString(), {
                    responseType: 'arraybuffer',
                    timeout: 15000,
                    maxContentLength: 1024 * 1024,
                });
                const ext = IMAGE_TYPES[String(res.headers['content-type']).split(';')[0]];
                if (!ext) throw new Error('unexpected avatar type');
                const file = `${p.id}.${ext}`;
                fs.writeFileSync(path.join(AVATAR_DIR, file), Buffer.from(res.data));
                p.avatarFile = file;
            } catch {
                failed++;
            }
        }
        if (failed > 0) console.error(`[contributors] ${failed} avatar downloads failed`);
    }

    handleGet = (_req: Request, res: Response): void => {
        if (!this.state) {
            res.status(503).json({ Error: 503, Reason: 'Contributors are still loading' });
            return;
        }
        res.set('Cache-Control', 'public, max-age=3600');
        res.json({
            projects: this.state.projects,
            contributors: this.state.contributors.map((p) => ({
                login: p.login,
                commits: p.commits,
                projects: p.projects,
                avatar: p.avatarFile ? `/contributors/avatars/${p.avatarFile}` : null,
            })),
        });
    };

    /** Only files named in the current list are served, so the URL never reaches the disk path. */
    handleAvatar = (req: Request<{ file: string }>, res: Response): void => {
        const file = this.state?.contributors.find((p) => p.avatarFile === req.params.file)?.avatarFile;
        if (!file) {
            res.status(404).end();
            return;
        }
        res.sendFile(file, { root: AVATAR_DIR, maxAge: '1d' }, (err) => {
            if (err && !res.headersSent) res.status(404).end();
        });
    };
}
