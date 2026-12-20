"use client";

import { motion } from "motion/react";

type Option<T extends string> = {
  value: T;
  label: string;
};

/** Segmented control with a shared-element active pill (`layoutId`). */
export function Segmented<T extends string>({
  "aria-label": ariaLabel,
  layoutId,
  options,
  value,
  onChange,
}: {
  "aria-label": string;
  layoutId: string;
  options: Option<T>[];
  value: T;
  onChange: (value: T) => void;
}) {


  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            className={`seg-btn${active ? " active" : ""}${active ? " has-motion-indicator" : ""}`}
            onClick={() => onChange(opt.value)}
          >
            {active ? (
              <motion.span
                layoutId={layoutId}
                className="seg-active-indicator"
                transition={{ type: "spring", stiffness: 420, damping: 36 }}
              />
            ) : null}
            <span className="seg-btn-label">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}
