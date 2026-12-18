/** Compare names ignoring case, spaces and punctuation ("Stranger Realms" = "StrangerRealms"). */
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Is this JAR named after the addon or its repo, e.g. `Challenges-1.9.0.jar`? */
function isOwnJar(fileName: string, names: string[]): boolean {
    if (!/\.jar$/i.test(fileName) || /-(?:sources|javadoc)\.jar$/i.test(fileName)) return false;
    const prefix = norm(fileName.split(/-\d/)[0]);
    return names.some((name) => norm(name) === prefix);
}

/**
 * Pick an addon's plugin JAR from a release's assets. JARs named after the
 * addon or its GitHub repo win, so a stray JAR from another addon is ignored.
 * Otherwise: the only asset if there is one, or the last one named like
 * `Name-1.2.3[-SNAPSHOT-b45].jar`.
 */
export function pickJarAsset<T extends { name: string }>(
    assets: T[],
    addon: { name: string; github: string },
): T | undefined {
    const names = [addon.name, addon.github.split('/')[1]];
    const own = assets.filter((a) => isOwnJar(a.name, names));
    const pool = own.length > 0 ? own : assets;
    if (pool.length === 1) return pool[0];
    const versioned = pool.filter((a) =>
        /[a-z]{3,20}-[0-9.]{1,10}(?:-snapshot-b[0-9]{0,20})?.jar/.test(a.name.toLowerCase()),
    );
    return versioned[versioned.length - 1] ?? own[own.length - 1];
}
