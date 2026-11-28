import type { Metadata } from "next";
import { AgeForm } from "./age-form";

export const metadata: Metadata = { title: "Confirm your age" };
export const dynamic = "force-dynamic";

export default function AgeGatePage() {
  return <AgeForm />;
}
