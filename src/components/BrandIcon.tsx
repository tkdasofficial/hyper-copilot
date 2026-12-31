import React from 'react';

export const DARK_APP_ICON_SRC = '/icon-dark.svg';
export const LIGHT_APP_ICON_SRC = '/icon-light.svg';

/**
 * Theme-aware vector Hyper Copilot app icon (direct SVG conversion).
 * - Dark theme: black background, white aperture symbol.
 * - Light theme: white background, black aperture symbol.
 */
export const BrandIcon: React.FC<{
  className?: string;
  alt?: string;
  imgClassName?: string;
}> = ({ className = 'w-8 h-8 rounded-full', alt = 'Hyper Copilot', imgClassName = 'p-[8%]' }) => {
  return (
    <span
      className={`inline-flex items-center justify-center overflow-hidden bg-white dark:bg-[#0b0c0e] select-none ${className}`}
    >
      <img
        src={LIGHT_APP_ICON_SRC}
        alt={alt}
        draggable={false}
        className={`w-full h-full object-contain dark:hidden ${imgClassName}`}
      />
      <img
        src={DARK_APP_ICON_SRC}
        alt={alt}
        draggable={false}
        className={`hidden dark:block w-full h-full object-contain ${imgClassName}`}
      />
    </span>
  );
};
