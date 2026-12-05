import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export interface WeblinkConfig {
    url: string;
    path: string;
    branch: string;
}

const DEFAULTS: WeblinkConfig = {
    url: 'https://github.com/BentoBoxWorld/weblink.git',
    // resolved relative to the process cwd (which is dist/ at runtime,
    // matching how config.json / thirdparty.json are read)
    path: './../data/weblink',
    branch: 'master',
};

export class WeblinkSync {
    readonly config: WeblinkConfig;
    private syncing = false;

    constructor(overrides: Partial<WeblinkConfig> = {}) {
        this.config = { ...DEFAULTS, ...overrides };
    }

    get localPath(): string {
        return path.resolve(this.config.path);
    }

    get blueprintsDir(): string {
        return path.join(this.localPath, 'blueprints');
    }

    private isRepo(): boolean {
        return fs.existsSync(path.join(this.localPath, '.git'));
    }

    async sync(): Promise<void> {
        if (this.syncing) return;
        this.syncing = true;
        try {
            if (!fs.existsSync(this.localPath)) {
                fs.mkdirSync(this.localPath, { recursive: true });
            }
            if (this.isRepo()) {
                await this.pull();
            } else {
                await this.clone();
            }
        } catch (err) {
            console.error('[weblink] sync failed:', (err as Error).message);
        } finally {
            this.syncing = false;
        }
    }

    private async clone(): Promise<void> {
        const parent = path.dirname(this.localPath);
        const target = path.basename(this.localPath);
        await execFileP(
            'git',
            ['clone', '--depth', '1', '--branch', this.config.branch, this.config.url, target],
            { cwd: parent },
        );
        console.log('[weblink] cloned', this.config.url, '→', this.localPath);
    }

    private async pull(): Promise<void> {
        // `git pull --ff-only` on a shallow clone fails once history diverges
        // from the single fetched commit, leaving the clone stale forever.
        // The clone is a read-only mirror, so fetch the tip and hard-reset.
        const { branch } = this.config;
        await execFileP('git', ['fetch', '--depth', '1', 'origin', branch], { cwd: this.localPath });
        await execFileP('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: this.localPath });
    }
}
