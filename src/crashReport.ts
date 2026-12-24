import axios from 'axios';

/** How long the same error stays quiet on Discord after it has been reported. */
const REPEAT_MS = 10 * 60 * 1000;
/** At most this many different errors go to Discord in that time. */
const MAX_REPORTS = 10;
/** Discord rejects an embed description over 4096 characters. */
const MAX_STACK = 3500;

/** When each recently reported error was last sent, by message. */
const recent = new Map<string, number>();

/** Accepts a full URL or just the `/api/webhooks/...` path, like the blog webhook. */
const webhookUrl = (hook: string): string => (/^https?:\/\//i.test(hook) ? hook : `https://discord.com${hook}`);

function shouldSend(message: string, now: number): boolean {
    recent.forEach((at, key) => {
        if (now - at >= REPEAT_MS) recent.delete(key);
    });
    if (recent.has(message) || recent.size >= MAX_REPORTS) return false;
    recent.set(message, now);
    return true;
}

/**
 * Log an uncaught error and, if a webhook is configured, tell Discord.
 *
 * This runs from the `uncaughtException` handler, where anything thrown or
 * rejected comes straight back as another uncaught exception. It must
 * therefore never reject: a failed report is logged and forgotten.
 */
export async function reportCrash(err: unknown, webhook?: string): Promise<void> {
    try {
        const message = String(err);
        const stack = (err instanceof Error && err.stack) || message;
        console.error('[crash] uncaught exception:', stack);
        if (!webhook || !shouldSend(message, Date.now())) return;
        await axios.post(
            webhookUrl(webhook),
            {
                embeds: [
                    {
                        title: 'Website Error',
                        description: '```\n' + stack.slice(0, MAX_STACK).replace(/```/g, "'''") + '\n```',
                        color: 16711680,
                    },
                ],
            },
            { timeout: 10000 },
        );
    } catch (e) {
        // Only the message: an axios error also carries the webhook URL, which is a secret.
        console.error('[crash] could not report to Discord:', (e as Error)?.message ?? 'unknown error');
    }
}
