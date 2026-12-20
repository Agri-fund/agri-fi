'use client';

import Image, { ImageProps } from 'next/image';
import { useState } from 'react';

interface ProgressiveImageProps
  extends Omit<ImageProps, 'onError' | 'onLoad'> {
  containerClassName?: string;
  aspectRatio?: string | number;
  fallbackText?: string;
  retryLabel?: string;
}

/**
 * Responsive image wrapper that keeps layout dimensions stable, shows a
 * placeholder while loading, and gives users an accessible retry when an
 * asset fails to load.
 */
export default function ProgressiveImage({
  src,
  alt,
  sizes,
  fill,
  width,
  height,
  priority = false,
  className,
  containerClassName,
  aspectRatio,
  fallbackText = 'Image unavailable',
  retryLabel = 'Retry',
  ...rest
}: ProgressiveImageProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const ratio =
    aspectRatio ??
    (typeof width === 'number' && typeof height === 'number'
      ? `${width} / ${height}`
      : undefined);

  if (!src || failed) {
    return (
      <div
        className={`flex h-full w-full flex-col items-center justify-center gap-2 bg-slate-100 text-slate-500 ${containerClassName ?? ''}`}
        style={{ aspectRatio: ratio }}
      >
        <div role="img" aria-label={alt} className="flex flex-col items-center gap-1">
          <span aria-hidden="true" className="text-xl">
            🖼️
          </span>
          <span className="px-2 text-center text-xs">{fallbackText}</span>
        </div>
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            setLoaded(false);
            setAttempt((value) => value + 1);
          }}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 focus:outline-none focus:ring-2 focus:ring-emerald-500"
        >
          {retryLabel}
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="progressive-image"
      className={`relative overflow-hidden ${containerClassName ?? ''}`}
      style={{ aspectRatio: fill ? ratio : undefined }}
    >
      {!loaded && (
        <span
          aria-hidden="true"
          data-testid="progressive-image-placeholder"
          className="absolute inset-0 animate-pulse bg-slate-200"
        />
      )}
      <Image
        key={attempt}
        src={src}
        alt={alt}
        sizes={sizes ?? (fill ? '100vw' : undefined)}
        fill={fill}
        width={fill ? undefined : width}
        height={fill ? undefined : height}
        priority={priority}
        loading={priority ? 'eager' : 'lazy'}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={`${className ?? ''} ${loaded ? 'opacity-100' : 'opacity-0'} transition-opacity duration-300`}
        {...rest}
      />
    </div>
  );
}
