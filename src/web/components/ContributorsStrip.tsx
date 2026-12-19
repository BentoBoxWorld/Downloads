import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowRight } from '@fortawesome/free-solid-svg-icons';
import { ContributorList, GetContributors } from '../ApiRequestManager';

const SHOWN = 10;

/**
 * Home page pointer to /contributors. Its size doesn't depend on the data, so
 * nothing below it moves (notably #presets-anchor) when the list arrives.
 */
export default function ContributorsStrip() {
    const [data, setData] = useState<ContributorList | null>(null);
    useEffect(() => {
        GetContributors()
            .then(setData)
            .catch(() => {
                /* the strip still works as a plain link */
            });
    }, []);

    const faces = (data?.contributors ?? []).filter((p) => p.avatar).slice(0, SHOWN);

    return (
        <div className="bb-contrib-strip">
            <div className="bb-contrib-faces" aria-hidden="true">
                {faces.map((p) => (
                    <img key={p.login} src={p.avatar ?? ''} alt="" width={44} height={44} loading="lazy" />
                ))}
            </div>
            <p>
                <b>{data ? `${data.contributors.length} people` : 'Volunteers'}</b> have helped build BentoBox and its
                addons.
            </p>
            <Link to="/contributors" className="bb-btn bb-btn-ghost">
                Meet the contributors
                <FontAwesomeIcon icon={faArrowRight} />
            </Link>
        </div>
    );
}
