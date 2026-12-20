import ProgressiveImage from '@/components/ui/ProgressiveImage';

interface DealGalleryProps {
  images: string[];
  commodity: string;
}

const GALLERY_SIZES =
  '(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw';

/**
 * Deal photo gallery with progressive, responsive images. The first image is
 * loaded eagerly so above-the-fold content is not delayed; the rest are lazy.
 */
export default function DealGallery({ images, commodity }: DealGalleryProps) {
  if (!images || images.length === 0) return null;

  return (
    <section
      aria-label={`${commodity} deal gallery`}
      className="card p-4 sm:p-5"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {images.map((src, index) => (
          <ProgressiveImage
            key={`${src}-${index}`}
            src={src}
            alt={`${commodity} gallery image ${index + 1}`}
            fill
            sizes={GALLERY_SIZES}
            priority={index === 0}
            aspectRatio="4 / 3"
            containerClassName="rounded-xl bg-slate-100"
            className="object-cover"
          />
        ))}
      </div>
    </section>
  );
}
