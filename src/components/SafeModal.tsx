import React, { useEffect } from 'react';

interface SafeModalProps {
  children: React.ReactNode;
  maxWidthClass?: string;
  zIndexClass?: string;
  backdropClass?: string;
  onBackdropClick?: () => void;
  panelClassName?: string;
}

/**
 * Shared modal wrapper that respects Android edge-to-edge Safe Areas
 * (env(safe-area-inset-*) + Capacitor SystemBars CSS vars), limits height
 * to 90dvh minus safe areas, and keeps headers/footers pinned while body scrolls.
 */
export default function SafeModal({
  children,
  maxWidthClass = 'max-w-md',
  zIndexClass = 'z-50',
  backdropClass = 'bg-black/60 backdrop-blur-xs',
  onBackdropClick,
  panelClassName = 'bg-white rounded-2xl shadow-2xl'
}: SafeModalProps) {
  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  return (
    <div
      className={`modal-safe-overlay fixed inset-0 ${backdropClass} ${zIndexClass} flex items-center justify-center overflow-y-auto`}
      onClick={(e) => {
        if (onBackdropClick && e.target === e.currentTarget) {
          onBackdropClick();
        }
      }}
    >
      <div
        className={`modal-safe-panel ${panelClassName} ${maxWidthClass} w-full my-auto`}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}
