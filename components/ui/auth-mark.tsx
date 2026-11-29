/**
 * The orbit mark, centred above sign-in and sign-up.
 *
 * Same artwork as the app icon and the installed icon, so the first screen a
 * student sees already carries the product's mark instead of a bare form.
 */
export function AuthMark() {
  return (
    <div className="flex justify-center pt-1">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/brand/clgwalamatch-orbit.png"
        alt="clgwalamatch"
        width={96}
        height={96}
        className="size-24 rounded-[22px] ring-1 ring-white/8"
      />
    </div>
  );
}
