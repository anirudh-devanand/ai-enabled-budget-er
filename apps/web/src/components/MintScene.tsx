"use client";

import { useEffect, useRef, useState } from "react";

const mark = "M1 6c8-5 13 2 17 10L23 6l7 13L37 3h6L30 32l-8-14-7 14L1 6Z";

// A fan of fine curves gives each moving layer the texture of an engraving.
function Lines({ front = false }: { front?: boolean }) {
  const count = front ? 44 : 36;
  return <g className={front ? "ribbon-front" : "ribbon-back"}
    fill="none" stroke={front ? "url(#thread)" : "url(#silk)"} strokeWidth={front ? 1.1 : 0.85}>
    {Array.from({length: count}, (_, row) => {
      const i = row * (front ? 1.25 : 1.3125);
      const d = front
        ? "M-720 " + (710 + i * 6) + " C-150 " + (610 + i * 10) + " 5 " + (505 + i * 4) +
          " 340 " + (631 + i * 3) + " S740 " + (470 + i * 7) + " 1100 " + (346 - i * 7)
        : "M-660 " + (930 - i * 6) + " C-40 " + (850 - i * 11) + " 60 " + (570 - i * 5) +
          " 360 " + (520 + i * 3) + " S720 " + (20 + i * 10) + " 1050 " + (204 - i * 5);
      return <path d={d} key={i}/>;
    })}
  </g>;
}

export function MintScene({ compact = false }: {compact?: boolean}) {
  const root = useRef<HTMLDivElement>(null);
  const [paused, setPaused] = useState(false);
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    const node = root.current;
    if (!node || compact || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(node);
    return () => observer.disconnect();
  }, [compact]);

  return <div className="mint" ref={root} data-paused={paused || !visible || compact}>
    <svg className="mint-scene" viewBox="0 0 1000 1000" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="thread" gradientUnits="userSpaceOnUse" x1="-130" y1="580" x2="940" y2="460">
          <stop stopColor="#b6b99c" stopOpacity="0"/>
          <stop offset=".32" stopColor="#bb9966" stopOpacity=".43"/>
          <stop offset=".53" stopColor="#ffe6ab" stopOpacity=".95"/>
          <stop offset=".68" stopColor="#c5995d" stopOpacity=".47"/>
          <stop offset=".83" stopColor="#fbdb98" stopOpacity=".83"/>
          <stop offset="1" stopColor="#bb9966" stopOpacity=".05"/>
        </linearGradient>
        <linearGradient id="silk" gradientUnits="userSpaceOnUse" x1="-80" y1="350" x2="940" y2="400">
          <stop stopColor="#9fdbbe" stopOpacity="0"/>
          <stop offset=".31" stopColor="#8bcbb4" stopOpacity=".61"/>
          <stop offset=".6" stopColor="#ebedc4" stopOpacity=".17"/>
          <stop offset=".78" stopColor="#c5dace" stopOpacity=".57"/>
          <stop offset="1" stopColor="#53ab92" stopOpacity="0"/>
        </linearGradient>
        <linearGradient id="rim" x2=".8" y2="1">
          <stop stopColor="#835c29"/><stop offset=".12" stopColor="#ffe6a8"/>
          <stop offset=".26" stopColor="#a67d42"/><stop offset=".43" stopColor="#fff8d6"/>
          <stop offset=".6" stopColor="#deb471"/><stop offset=".74" stopColor="#775025"/>
          <stop offset=".88" stopColor="#f9db94"/><stop offset="1" stopColor="#c48b45"/>
        </linearGradient>
        <linearGradient id="metal" x1=".05" y1=".2" x2=".95" y2=".85">
          <stop stopColor="#f4ce87"/><stop offset=".19" stopColor="#fff0bf"/>
          <stop offset=".51" stopColor="#d8aa62"/><stop offset=".69" stopColor="#ebc37d"/>
          <stop offset="1" stopColor="#ffedb3"/>
        </linearGradient>
        <linearGradient id="stamp" x1=".15" y1="0" x2=".7" y2="1">
          <stop stopColor="#ffeabe"/><stop offset=".38" stopColor="#d29c4b"/>
          <stop offset=".75" stopColor="#a97534"/><stop offset="1" stopColor="#d8ac63"/>
        </linearGradient>
        <linearGradient id="ray" x1="0" x2="1" y1="0" y2="0">
          <stop stopColor="#fffcee" stopOpacity="0"/><stop offset=".52" stopColor="#fffcee" stopOpacity=".56"/>
          <stop offset="1" stopColor="#fffcee" stopOpacity="0"/>
        </linearGradient>
        <clipPath id="face"><circle r="137"/></clipPath>
        <pattern id="brushed" width="3" height="2" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)">
          <path d="M0 0h3" stroke="#815016" strokeWidth=".6" opacity=".22"/>
        </pattern>
      </defs>
      <Lines/>
      <g transform="translate(500 478)">
        <g className="medal-float">
          <g transform="rotate(-14) scale(.88 1)">
            <circle cx="11" cy="6" r="140" fill="url(#rim)" stroke="#f0d794" strokeWidth="1.2"/>
            <circle cx="10" cy="6" r="135" stroke="#5c411e" strokeWidth="10" strokeDasharray="1.45 2.8" opacity=".7"/>
            <circle r="140" fill="url(#rim)" stroke="#fff5ca" strokeWidth="1.3"/>
            <circle r="133" fill="#a77939" stroke="#f7db9a" strokeWidth="2"/>
            <circle r="130" fill="url(#metal)" stroke="#ffedbf" strokeWidth="1.5"/>
            <circle r="130" fill="url(#brushed)"/>
            <circle r="121" stroke="#98682a" strokeDasharray=".5 5.26" strokeLinecap="round" strokeWidth="2.2" opacity=".65"/>
            <circle r="115" stroke="#987138" opacity=".68"/>
            <circle r="113" stroke="#fff4c6" strokeWidth="1.4"/>
            <g transform="translate(-78 -61) scale(3.55)">
              <path d={mark} fill="#fff8cd" transform="translate(.6 1.2)"/>
              <path d={mark} fill="#83561f" transform="translate(-.35 -.5)"/>
              <path d={mark} fill="url(#stamp)" stroke="#b88643" strokeWidth=".22"/>
              <path d="M2 11c8-6 12 7 18 10s9-1 12-3l7-4" stroke="#ffdf97" strokeWidth="1.7"/>
            </g>
            <g clipPath="url(#face)">
              <g transform="rotate(24)"><rect className="metal-sheen" x="-76" y="-154" width="152" height="308" fill="url(#ray)"/></g>
            </g>
          </g>
        </g>
      </g>
      <Lines front/>
    </svg>
    {!compact && <button type="button" className="motion-control" aria-label={paused ? "Play animation" : "Pause animation"}
      onClick={() => setPaused(value => !value)}>
      <svg viewBox="0 0 24 24" width="21" height="21" fill="currentColor" aria-hidden>
        <path d={paused ? "M7 4l12 8-12 8z" : "M6.5 5h3v14h-3zm8 0h3v14h-3z"}/>
      </svg>
    </button>}
  </div>;
}
