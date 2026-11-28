/** First name for warm microcopy ("Say hi to Aarav"), safe on odd input. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}
