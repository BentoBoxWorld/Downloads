import React, { useEffect, useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faDiscord, faGithub } from '@fortawesome/free-brands-svg-icons';
import { faBook } from '@fortawesome/free-solid-svg-icons';
import CountUp from './CountUp';
import { Contributor, ContributorList, GetContributors } from '../ApiRequestManager';

const TOP = 5;
const num = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;

function Avatar({ person, size }: Readonly<{ person: Contributor; size: number }>) {
    if (!person.avatar) {
        return (
            <span className="bb-contrib-initial" aria-hidden="true">
                {person.login[0].toUpperCase()}
            </span>
        );
    }
    return <img src={person.avatar} alt="" width={size} height={size} loading="lazy" decoding="async" />;
}

function Total({ value, label }: Readonly<{ value: number; label: string }>) {
    return (
        <div className="bb-contrib-total">
            <dd>
                <CountUp value={value} />
            </dd>
            <dt>{label}</dt>
        </div>
    );
}

export default function Contributors() {
    const [data, setData] = useState<ContributorList | null>(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        // Links here sit far down other pages, and the router keeps their scroll position.
        window.scrollTo(0, 0);
        GetContributors()
            .then(setData)
            .catch(() => setFailed(true));
    }, []);

    const people = data?.contributors ?? [];
    const top = people.slice(0, TOP);
    const rest = people.slice(TOP);
    const commits = people.reduce((sum, p) => sum + p.commits, 0);

    return (
        <div className="bb-contrib">
            <section
                className="bb-mc-bg"
                style={{ ['--bb-hero-image' as string]: "url('/bg-skyblock.jpg')" } as React.CSSProperties}
            >
                <div className="bb-hero-padding bb-contrib-hero">
                    <h1>The people behind BentoBox</h1>
                    <p>
                        BentoBox and its addons are written, translated and documented by volunteers. Thank you to
                        everyone here.
                    </p>
                    {data && (
                        <dl>
                            <Total value={people.length} label="contributors" />
                            <Total value={commits} label="commits" />
                            <Total value={data.projects} label="projects" />
                        </dl>
                    )}
                </div>
            </section>

            {!data && (
                <output className="bb-contrib-status">
                    {failed
                        ? 'The contributor list could not be loaded. Please try again in a few minutes.'
                        : 'Loading contributors…'}
                </output>
            )}

            {data && (
                <div className="bb-contrib-body">
                    <section className="bb-contrib-top">
                        <h2>Most commits</h2>
                        <ol>
                            {top.map((p) => (
                                <li key={p.login}>
                                    <a
                                        className="bb-focus"
                                        href={`https://github.com/${p.login}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                    >
                                        <Avatar person={p} size={52} />
                                        <span className="bb-contrib-name">{p.login}</span>
                                        <span className="bb-contrib-count">{num(p.commits)}</span>
                                        <span className="bb-contrib-bar" aria-hidden="true">
                                            <span style={{ width: `${(p.commits / top[0].commits) * 100}%` }} />
                                        </span>
                                        <span className="bb-contrib-sub">{plural(p.projects, 'project')}</span>
                                    </a>
                                </li>
                            ))}
                        </ol>
                    </section>

                    <section>
                        <h2>
                            Everyone else <span>{num(rest.length)} people</span>
                        </h2>
                        <ul className="bb-contrib-wall">
                            {rest.map((p) => (
                                <li key={p.login}>
                                    <a
                                        className="bb-focus"
                                        href={`https://github.com/${p.login}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        aria-label={`${p.login}, ${plural(p.commits, 'commit')}`}
                                    >
                                        <Avatar person={p} size={64} />
                                        <span className="bb-contrib-tip" aria-hidden="true">
                                            <b>{p.login}</b>
                                            {plural(p.commits, 'commit')} in {plural(p.projects, 'project')}
                                        </span>
                                    </a>
                                </li>
                            ))}
                        </ul>
                    </section>
                </div>
            )}

            <section className="bb-contrib-join">
                <div>
                    <h2>Add your name</h2>
                    <p>Fix a bug, translate an addon or improve the docs. Small changes count.</p>
                </div>
                <div className="bb-contrib-actions">
                    <a className="bb-btn bb-btn-ink" href="https://github.com/BentoBoxWorld">
                        <FontAwesomeIcon icon={faGithub} /> Browse the code
                    </a>
                    <a className="bb-btn bb-btn-ghost" href="https://docs.bentobox.world/">
                        <FontAwesomeIcon icon={faBook} /> Read the docs
                    </a>
                    <a className="bb-btn bb-btn-ghost" href="https://discord.gg/KwjFBUaNSt">
                        <FontAwesomeIcon icon={faDiscord} /> Ask on Discord
                    </a>
                </div>
            </section>
        </div>
    );
}
