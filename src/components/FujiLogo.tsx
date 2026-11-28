import { useId } from 'react';

export function FujiLogo({ className = 'w-8 h-8' }: { className?: string }) {
  const uid = useId().replace(/:/g, '');
  const auraId = `fuji-aura-${uid}`;
  const mainId = `fuji-main-${uid}`;
  const sheenId = `fuji-sheen-${uid}`;
  const sparkId = `fuji-spark-${uid}`;

  return (
    <svg
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <radialGradient id={auraId} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.34" />
          <stop offset="55%" stopColor="#8B5CF6" stopOpacity="0.16" />
          <stop offset="82%" stopColor="#EC4899" stopOpacity="0.06" />
          <stop offset="100%" stopColor="#3B82F6" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={mainId} x1="68" y1="68" x2="444" y2="444" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#2563EB" />
          <stop offset="35%" stopColor="#7C3AED" />
          <stop offset="68%" stopColor="#06B6D4" />
          <stop offset="100%" stopColor="#EC4899" />
        </linearGradient>
        <linearGradient id={sheenId} x1="420" y1="90" x2="120" y2="420" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22D3EE" stopOpacity="0.72" />
          <stop offset="48%" stopColor="#818CF8" stopOpacity="0.18" />
          <stop offset="100%" stopColor="#F472B6" stopOpacity="0.55" />
        </linearGradient>
        <linearGradient id={sparkId} x1="364" y1="86" x2="424" y2="146" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#22D3EE" />
          <stop offset="100%" stopColor="#A855F7" />
        </linearGradient>
      </defs>

      <circle cx="256" cy="256" r="238" fill={`url(#${auraId})`} />

      <path
        d="M236 68 C244 40 268 40 276 68 C295 145 367 217 444 236 C472 244 472 268 444 276 C367 295 295 367 276 444 C268 472 244 472 236 444 C217 367 145 295 68 276 C40 268 40 244 68 236 C145 217 217 145 236 68 Z"
        fill={`url(#${mainId})`}
      />

      <path
        d="M236 68 C244 40 268 40 276 68 C295 145 367 217 444 236 C472 244 472 268 444 276 C367 295 295 367 276 444 C268 472 244 472 236 444 C217 367 145 295 68 276 C40 268 40 244 68 236 C145 217 217 145 236 68 Z"
        fill={`url(#${sheenId})`}
      />

      <path
        d="M250 154 C253 142 259 142 262 154 C272 204 308 240 358 250 C370 253 370 259 358 262 C308 272 272 308 262 358 C259 370 253 370 250 358 C240 308 204 272 154 262 C142 259 142 253 154 250 C204 240 240 204 250 154 Z"
        fill="#FFFFFF"
        fillOpacity="0.94"
      />

      <path
        d="M391 84 C393 77 397 77 399 84 C403 102 414 113 432 117 C439 119 439 123 432 125 C414 129 403 140 399 158 C397 165 393 165 391 158 C387 140 376 129 358 125 C351 123 351 119 358 117 C376 113 387 102 391 84 Z"
        fill={`url(#${sparkId})`}
      />
    </svg>
  );
}
