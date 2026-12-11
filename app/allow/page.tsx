import { AllowClient } from "./allow-client.tsx";

export const dynamic = "force-dynamic";

// /allow?origin=<scheme://host[:port]>
//
// The confirmation page behind `/?allow=…`. Requires authentication (proxy.ts keeps the gate) and
// never auto-submits: the user reads what will be allowed and clicks the button. The allowance is
// time-boxed; persisting it to the config file is an explicit opt-in checkbox.
export default async function AllowPage({
  searchParams,
}: {
  searchParams: Promise<{ origin?: string }>;
}) {
  const params = await searchParams;
  return <AllowClient origin={params.origin || ""} />;
}
