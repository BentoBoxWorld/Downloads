import React, { useEffect, useRef, useState } from 'react';

const DURATION_MS = 1400;
const format = (n: number) => n.toLocaleString('en-US');

/** Counting needs motion to be welcome and a way to tell when the number is on screen. */
function canAnimate(): boolean {
    return 'IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * A headline number that counts up from zero the first time it is seen, and
 * carries on from where it is if the value changes. The real value is in the
 * page throughout (transparent while counting), so it holds the final width
 * and is what screen readers announce.
 */
export default function CountUp({ value, suffix = '' }: Readonly<{ value: number; suffix?: string }>) {
    const ref = useRef<HTMLSpanElement>(null);
    const current = useRef(0);
    const [animate] = useState(canAnimate);
    const [seen, setSeen] = useState(false);
    const [shown, setShown] = useState(0);

    useEffect(() => {
        if (!animate || !ref.current) return undefined;
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((e) => e.isIntersecting)) {
                setSeen(true);
                observer.disconnect();
            }
        });
        observer.observe(ref.current);
        return () => observer.disconnect();
    }, [animate]);

    useEffect(() => {
        if (!seen) return undefined;
        const from = current.current;
        let start: number | undefined;
        let frame = 0;
        const step = (now: number) => {
            start ??= now;
            const t = Math.min((now - start) / DURATION_MS, 1);
            // Fast at first, then slowing into the final value.
            current.current = Math.round(from + (value - from) * (1 - (1 - t) ** 4));
            setShown(current.current);
            if (t < 1) frame = requestAnimationFrame(step);
        };
        frame = requestAnimationFrame(step);
        return () => cancelAnimationFrame(frame);
    }, [seen, value]);

    const counting = animate && shown !== value;
    return (
        <span ref={ref} className={counting ? 'bb-count bb-counting' : 'bb-count'}>
            <span>
                {format(value)}
                {suffix}
            </span>
            {counting && (
                <span aria-hidden="true">
                    {format(shown)}
                    {suffix}
                </span>
            )}
        </span>
    );
}
