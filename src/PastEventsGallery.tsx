import { usePastEventGallery } from "./admin/eventsDirectory";

export default function PastEventsGallery() {
  const { photos, loading } = usePastEventGallery();
  if (loading || photos.length === 0) return null;
  return (
    <section className="bg-[#081d2b] px-[clamp(24px,8vw,128px)] py-[64px] text-white" aria-labelledby="past-events-title">
      <div className="mx-auto max-w-[1184px]">
        <p className="mb-3 text-[11px] font-semibold tracking-[0.14em] text-[#e6ba65]">MOMENTS WE’VE SHARED</p>
        <h2 id="past-events-title" className="mb-7 text-[clamp(28px,4vw,46px)] font-semibold tracking-[-0.04em]">Past events</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {photos.map((photo) => (
            <figure key={photo.id} className="overflow-hidden rounded-[14px] bg-[#123247]">
              {photo.mimeType.startsWith("video/") ? (
                <iframe className="aspect-[4/3] w-full bg-[#123247]" src={photo.mediaUrl} title={photo.caption || photo.name} allow="autoplay; encrypted-media" allowFullScreen />
              ) : (
                <img className="aspect-[4/3] w-full object-cover" src={photo.mediaUrl} alt={photo.caption || photo.name} loading="lazy" />
              )}
              {photo.caption && <figcaption className="px-4 py-3 text-[13px] leading-[1.5] text-white/85">{photo.caption}</figcaption>}
            </figure>
          ))}
        </div>
      </div>
    </section>
  );
}
