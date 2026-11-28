"use client";

import { createAuthClient } from "better-auth/react";
import { inferAdditionalFields } from "better-auth/client/plugins";

/**
 * Browser client. Base URL is the current origin, so previews and production
 * both work without another env var. Custom user fields are typed here to match
 * lib/auth/server.ts.
 */
export const authClient = createAuthClient({
  plugins: [
    inferAdditionalFields({
      user: {
        dob: { type: "string", required: false, input: true },
        collegeId: { type: "number", required: false, input: true },
      },
    }),
  ],
});

export const { signIn, signUp, signOut, useSession } = authClient;
