/**
 * Unique pairs for "match anyone with anyone".
 *
 * Ids are deduped and sorted, each pair is ordered (userA < userB, matching the
 * table check), and an already-existing pair is a skip, never an error.
 */
export function pairCombinations(userIds: string[]): { userA: string; userB: string }[] {
  const ids = [...new Set(userIds)].sort();
  const pairs: { userA: string; userB: string }[] = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      pairs.push({ userA: ids[i]!, userB: ids[j]! });
    }
  }
  return pairs;
}
