export type PickedCollege = { id: number; name: string; city: string; state: string };

/** Makes sure the picked AISHE row exists in the `colleges` table. */
export async function ensureCollegeRow(college: PickedCollege): Promise<boolean> {
  try {
    const response = await fetch("/api/colleges/ensure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(college),
    });
    return response.ok;
  } catch {
    return false;
  }
}
