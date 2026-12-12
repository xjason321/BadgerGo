import type { ReactElement } from "react";
import type { TurnIcon } from "../core/maneuvers";

/** Arrow for a turn instruction (24x24, currentColor). */
const PATHS: Record<TurnIcon, ReactElement> = {
  depart: <><path d="M12 20V5M6.5 10.5 12 5l5.5 5.5" /><circle cx="12" cy="20" r="1.4" fill="currentColor" /></>,
  straight: <path d="M12 20V5M6.5 10.5 12 5l5.5 5.5" />,
  right: <path d="M7 20v-7a4 4 0 0 1 4-4h8M15 5l4 4-4 4" />,
  left: <path d="M17 20v-7a4 4 0 0 0-4-4H5M9 5 5 9l4 4" />,
  "slight-right": <path d="M9 20v-6l7-7M10.5 6.5H16.5v6" />,
  "slight-left": <path d="M15 20v-6L8 7M13.5 6.5H7.5v6" />,
  "keep-right": <path d="M9 20v-6l7-7M10.5 6.5H16.5v6M9 14 6 11" />,
  "keep-left": <path d="M15 20v-6L8 7M13.5 6.5H7.5v6M15 14l3-3" />,
  "sharp-right": <path d="M8 20V5l9 9M17 8.5V14h-5.5" />,
  "sharp-left": <path d="M16 20V5l-9 9M7 8.5V14h5.5" />,
  uturn: <path d="M8 20V9a4 4 0 0 1 8 0v7M12.5 12.5 16 16l3.5-3.5" />,
  roundabout: <><circle cx="12" cy="9" r="4" /><path d="M12 20v-7M15 6l1.5-2.5M14.5 4.2l2 .1.2 2" /></>,
  merge: <path d="M7 4l5 7v9M17 4l-5 7" />,
  arrive: <><path d="M12 21s-6.5-5.7-6.5-11a6.5 6.5 0 0 1 13 0c0 5.3-6.5 11-6.5 11Z" /><circle cx="12" cy="10" r="2.3" /></>,
};

export function TurnArrow({ icon, size = 40, className }: { icon: TurnIcon; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      {PATHS[icon] ?? PATHS.straight}
    </svg>
  );
}
