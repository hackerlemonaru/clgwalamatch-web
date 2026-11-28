import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { samacharPosts, users } from "./schema";

describe("samachar_posts authorship", () => {
  it("allows a null poster, so a post outlives a deleted account", () => {
    const column = getTableConfig(samacharPosts).columns.find(
      (item) => item.name === "user_id",
    );
    expect(column).toBeDefined();
    expect(column?.notNull).toBe(false);
  });

  it("uses on delete set null for the users FK", () => {
    const config = getTableConfig(samacharPosts);
    const fk = config.foreignKeys.find((item) => item.reference().foreignTable === users);
    expect(fk).toBeDefined();
    expect(fk?.onDelete).toBe("set null");
  });
});
