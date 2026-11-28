/** Lowercase wordmark + accent dot. The only brand mark in the app. */
export function Wordmark() {
  return (
    <span className="flex items-center gap-1.5 text-lg font-bold lowercase">
      clgwalamatch
      <span aria-hidden className="bg-accent mb-0.5 inline-block size-1.5 rounded-full" />
    </span>
  );
}
