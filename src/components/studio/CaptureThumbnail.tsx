import React, { useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import type { HistoryIndexEntry } from '../../types';

interface CaptureThumbnailProps {
  item: HistoryIndexEntry;
  className?: string;
  /**
   * Full image already resolved by the parent context (e.g. the capture
   * inspector pane). CaptureThumbnail never fetches originals itself, so
   * gallery cards can never pull multi-megabyte images into the index
   * (AUD-017).
   */
  resolvedFullDataUrl?: string | null;
}

export const CaptureThumbnail: React.FC<CaptureThumbnailProps> = React.memo(
  ({ item, className = 'w-full h-full object-cover object-top', resolvedFullDataUrl }) => {
    // AUD-017: the preview priority is thumbnail -> parent-resolved original ->
    // placeholder. The full dataUrl is never used as a thumbnail fallback and
    // this component never fetches the full-resolution image on its own.
    const src =
      (item.thumbnailUrl && item.thumbnailUrl.length > 0 ? item.thumbnailUrl : null) ||
      resolvedFullDataUrl ||
      null;
    const [loadFailed, setLoadFailed] = useState(false);

    if (!src || loadFailed) {
      return (
        <div
          role="img"
          aria-label={`${item.title || 'Capture'} preview unavailable`}
          className="w-full h-full flex items-center justify-center bg-[var(--canvas)] text-[var(--ink-muted)]"
        >
          <ImageIcon size={16} strokeWidth={1.5} aria-hidden="true" />
        </div>
      );
    }

    return (
      <img
        src={src}
        alt={item.title || 'Captured screenshot'}
        loading="lazy"
        onError={() => setLoadFailed(true)}
        className={className}
      />
    );
  }
);
