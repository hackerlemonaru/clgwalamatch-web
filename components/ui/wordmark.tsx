/**
 * Brand lockup: orbit mark + lowercase name + the rose dot.
 *
 * The mark is the app icon's artwork (`public/brand/clgwalamatch-orbit.png`),
 * so the header, the tab and the installed icon all read as one product. It is
 * a plain <img> on purpose: a 28px mark does not benefit from the image
 * optimizer, and this avoids a client boundary for a static asset.
 */
export function Wordmark() {
  return (
    <span className="flex items-center gap-1.5 text-lg font-bold lowercase">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brand/clgwalamatch-orbit.png"
        alt=""
        aria-hidden
        className="h-7 w-7 rounded-[7px] object-cover"
      />
      clgwalamatch
      <span aria-hidden className="bg-accent mb-0.5 inline-block size-1.5 rounded-full" />
    </span>
  );
}
