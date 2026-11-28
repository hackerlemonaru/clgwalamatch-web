import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "@/lib/auth/server";

type Handler = ReturnType<typeof toNextJsHandler>;

let cached: Handler | null = null;

function handler(): Handler {
  if (!cached) cached = toNextJsHandler(getAuth());
  return cached;
}

export async function GET(request: Request) {
  return handler().GET(request);
}

export async function POST(request: Request) {
  return handler().POST(request);
}
