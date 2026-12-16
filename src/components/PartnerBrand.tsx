/**
 * Brand block for the FDF partner login (Raghu, 13 Dec 2026): Fondation de
 * France logo + "FDF Delivery Platform powered by Simpliigence".
 * The logo is loaded from the Fondation de France website; if it fails to
 * load we fall back to a red "FDF" tile so the sidebar never shows a broken image.
 */
import { useState } from 'react';

export const FDF_LOGO_URL = 'https://www.fondationdefrance.org/images/svg/logo_fondation_de_france.png';
export const FDF_RED = '#E2001A';

export function PartnerBrand({ compact }: { compact: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <div data-no-translate className={`${compact ? 'px-2 justify-center' : 'px-4'} pt-5 pb-4 flex items-center gap-2.5`}>
      <div
        className={`${compact ? 'w-10 h-10' : 'w-12 h-12'} bg-white rounded-xl flex items-center justify-center flex-shrink-0 overflow-hidden shadow-[0_6px_18px_rgba(226,0,26,0.25)]`}
        title="Fondation de France"
      >
        {failed ? (
          <span className="font-extrabold text-sm" style={{ color: FDF_RED }}>FDF</span>
        ) : (
          <img
            src={FDF_LOGO_URL}
            alt="Fondation de France"
            className="max-w-full max-h-full object-contain p-1"
            referrerPolicy="no-referrer"
            onError={() => setFailed(true)}
          />
        )}
      </div>
      {!compact && (
        <div className="min-w-0 leading-tight">
          <div className="text-white font-bold text-[0.98rem] tracking-tight">FDF Delivery Platform</div>
          <div className="text-[11px] text-sidebar-dim">
            powered by <span className="text-white/80 font-semibold">Simpliigence</span>
          </div>
        </div>
      )}
    </div>
  );
}
